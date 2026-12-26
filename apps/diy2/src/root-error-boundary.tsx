// root-error-boundary.tsx —— 根级错误边界：渲染 / 提交期抛错不再让整页变黑屏，也绝不整页阻塞。
//
// 背景（2026-12-23 用户报「打 / 时黑屏，刷新就好」、同日 /task/… 又报 removeChild）：
// 这两条都是 React 提交阶段抛的 DOM NotFoundError（insertBefore / removeChild：节点不在父节点里）。
// 根因查实（同日）：**第三方 Chrome 扩展（豆包 AI 助手）用 Range.surroundContents 把页面文本节点
// 搬进自己的 span、2 秒后又搬回来**，React 记着的父子关系就对不上了 —— 不是我们自己的 DOM 操作。
// 没有错误边界时 React 把整棵树卸掉 → <div id="root"> 变空 → dark 主题下就是一片黑。
//
// 2026-12-23 用户：「这种第三方的我们又控制不了，不要影响当前app」——所以只记日志，不弹卡。
// 2026-12-26 用户再次确认：**所有**边界错误都只记日志 / 提示，不要整页错误卡把人挡死。
// 2026-12-27 用户第三次报「仍全屏卡挡住界面」：上一版还留着「5 秒内炸够 IGNORE_LIMIT 次 →
// 整页兜底错误卡（fixed inset:0）」这条路；持续 DOM 不一致 + 50ms 固定重试 ≈150ms 就凑满阈值，
// 立刻全屏挡住。所以这一版把整页兜底路径**整条删掉**：
//   · 任何情况下都只出角落非阻断提示（带「重试」「重新加载」），没有全屏遮罩；
//   · 自动重试永不放弃，按同一错误签名的连续失败次数指数退避（首次 50ms，封顶 5s），
//     换错误或隔得久了重新计数 —— 错误消失后子树自己恢复。
//
// 样式写内联：错误可能发生在应用 CSS / 组件没挂全的时候，不能依赖它们。

import * as React from 'react';

import { isDomMismatchError } from './lib/dom-forensics';
import { reportDomIncident } from './lib/dom-incidents';

// 判据搬进 lib/dom-forensics（与取证 / 分级同一处）；这里继续导出给老调用方 / 既有单测。
export { isDomMismatchError };

interface RootErrorBoundaryState {
    readonly error: Error | null;
}

/** 错误 → 一行可读文案（给界面 / 测试用） */
export function errorTextOf(error: unknown): string {
    if (error instanceof Error) return error.message === '' ? error.name : `${error.name}: ${error.message}`;
    return String(error);
}

/** 首次自动重试的延迟（毫秒）：等这一帧错误渲染结束，下一拍再重挂子树（同步重挂会再抛成未捕获） */
export const RETRY_DELAY_MS = 50;
/** 退避上限（毫秒）：持续出错时最多每 5 秒试一次，不会 20 次/秒 空转 */
export const MAX_RETRY_DELAY_MS = 5_000;
/** 连续失败计数多久没再出错就清零（间隔久了算新的一轮） */
export const FAILURE_RESET_MS = 5_000;

/** 同一签名连续第 n 次失败后的自动重试延迟（指数退避，封顶；非法输入退回基础延迟） */
export function retryDelayFor(consecutiveFailures: number): number {
    const count = Number.isFinite(consecutiveFailures) ? Math.floor(consecutiveFailures) : 1;
    if (count <= 1) return RETRY_DELAY_MS;
    return Math.min(RETRY_DELAY_MS * 2 ** (count - 1), MAX_RETRY_DELAY_MS);
}

export class RootErrorBoundary extends React.Component<{ children: React.ReactNode }, RootErrorBoundaryState> {
    state: RootErrorBoundaryState = { error: null };

    /** 同一签名连续失败次数（只用来算退避延迟 / 同签名限频） */
    private consecutiveFailures = 0;
    private lastSignature = '';
    private lastFailureAt = 0;

    private retryTimer: ReturnType<typeof setTimeout> | undefined;

    static getDerivedStateFromError(error: unknown): RootErrorBoundaryState {
        return { error: error instanceof Error ? error : new Error(String(error)) };
    }

    componentDidCatch(error: unknown, info: React.ErrorInfo): void {
        // 始终记账（console + OTel/指标）—— 不管弹不弹提示
        console.error('[root-error-boundary]', error, info.componentStack);
        const now = Date.now();
        const signature = errorTextOf(error);
        // 同签名连续计数：换了错误、或距上次失败超过窗口 → 重新数
        if (signature !== this.lastSignature || now - this.lastFailureAt >= FAILURE_RESET_MS) {
            this.consecutiveFailures = 0;
        }
        this.consecutiveFailures += 1;
        this.lastSignature = signature;
        this.lastFailureAt = now;
        // 所有错误一律上报（DOM 不一致 → external_interference；其它 → app_error）
        reportDomIncident({ error, componentStack: info.componentStack ?? '' });
        // 永远安排自动重挂（不放弃、也不退到全屏卡）
        this.scheduleRetry(this.consecutiveFailures);
    }

    componentWillUnmount(): void {
        this.clearRetryTimer();
    }

    private clearRetryTimer(): void {
        if (this.retryTimer !== undefined) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
    }

    private scheduleRetry(consecutiveFailures: number): void {
        if (this.retryTimer !== undefined) return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            this.setState({ error: null });
        }, retryDelayFor(consecutiveFailures));
    }

    /** 提示上点「重试」：清计数，立即重挂子树 */
    private retryNow = (): void => {
        this.consecutiveFailures = 0;
        this.lastSignature = '';
        this.lastFailureAt = 0;
        this.clearRetryTimer();
        this.setState({ error: null });
    };

    render(): React.ReactNode {
        const { error } = this.state;
        if (error === null) return this.props.children;
        // 唯一的兜底形态：角落非阻断提示（不遮页面、不拦操作），带重试 / 重新加载
        return (
            <div
                role="status"
                data-root-error-boundary-notice
                style={{
                    position: 'fixed',
                    top: 12,
                    right: 12,
                    maxWidth: 420,
                    maxHeight: '60vh',
                    overflow: 'auto',
                    padding: '8px 12px',
                    borderRadius: 8,
                    border: '1px solid var(--border, #333)',
                    background: 'var(--card, #141416)',
                    color: 'var(--card-foreground, #f5f5f5)',
                    fontSize: 12,
                    lineHeight: 1.5,
                    fontFamily: 'system-ui, -apple-system, sans-serif',
                    boxShadow: '0 4px 16px rgba(0, 0, 0, 0.35)',
                    zIndex: 2147483647,
                }}
            >
                <div style={{ fontWeight: 600 }}>界面报错了，正在自动恢复…</div>
                <div
                    style={{
                        marginTop: 2,
                        color: 'var(--muted-foreground, #a1a1aa)',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-word',
                    }}
                >
                    {errorTextOf(error)}
                </div>
                <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
                    <button
                        type="button"
                        onClick={this.retryNow}
                        style={{
                            appearance: 'none',
                            border: '1px solid var(--border, #333)',
                            background: 'transparent',
                            color: 'var(--foreground, #f5f5f5)',
                            borderRadius: 6,
                            padding: '3px 10px',
                            fontSize: 12,
                            cursor: 'pointer',
                        }}
                    >
                        重试
                    </button>
                    <button
                        type="button"
                        onClick={() => window.location.reload()}
                        style={{
                            appearance: 'none',
                            border: '1px solid var(--primary, #3b82f6)',
                            background: 'var(--primary, #3b82f6)',
                            color: 'var(--primary-foreground, #fff)',
                            borderRadius: 6,
                            padding: '3px 10px',
                            fontSize: 12,
                            cursor: 'pointer',
                        }}
                    >
                        重新加载
                    </button>
                </div>
            </div>
        );
    }
}
