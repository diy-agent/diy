// root-error-boundary.tsx —— 根级错误边界：渲染 / 提交期抛错不再让整页变黑屏。
//
// 背景（2026-12-23 用户报「打 / 时黑屏，刷新就好」、同日 /task/… 又报 removeChild）：
// 这两条都是 React 提交阶段抛的 DOM NotFoundError（insertBefore / removeChild：节点不在父节点里）。
// 根因查实（同日）：**第三方 Chrome 扩展（豆包 AI 助手）用 Range.surroundContents 把页面文本节点
// 搬进自己的 span、2 秒后又搬回来**，React 记着的父子关系就对不上了 —— 不是我们自己的 DOM 操作。
// 没有错误边界时 React 把整棵树卸掉 → <div id="root"> 变空 → dark 主题下就是一片黑。
//
// 2026-12-23 用户：「这种第三方的我们又控制不了，不要影响当前app」——所以只记日志，不弹卡。
// 2026-12-26 用户再次确认：**所有**边界错误都只记日志 / 提示，不要整页错误卡把人挡死
// （上一版只有 DOM 不一致类这么做，其它错误仍弹卡 —— 用户 12-26 撞上一次 TypeError 后整页被卡住）。
//   · 一律：上报服务端遥测（含 componentStack）+ 继续渲染子树（下一次渲染自行恢复）；
//   · 同一时间窗内炸够 IGNORE_LIMIT 次（真恶性循环，再渲染也过不去）才退到兜底错误卡。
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

/** 认输的时间窗（毫秒）：窗外的不算数 */
export const IGNORE_WINDOW_MS = 5_000;
/** 一个时间窗内同一个错误最多无视几次；超了才当真的崩了（显兜底错误卡） */
export const IGNORE_LIMIT = 3;

/**
 * 这条错误要不要「只记日志、不动页面」（纯函数，便于测）。
 *
 * 所有错误一律先无视（重挂子树重试）；只有时间窗内炸够 IGNORE_LIMIT 次才当真的崩了（显兜底卡）。
 */
export function shouldIgnoreError(hits: readonly number[], now: number): boolean {
    return hits.filter((at) => now - at < IGNORE_WINDOW_MS).length < IGNORE_LIMIT;
}

/** 自动重试的延迟（毫秒）：等这一帧错误渲染结束，下一拍再重挂子树（同步重挂会再抛成未捕获） */
export const RETRY_DELAY_MS = 50;

export class RootErrorBoundary extends React.Component<{ children: React.ReactNode }, RootErrorBoundaryState> {
    state: RootErrorBoundaryState = { error: null };

    /** 错误的时间戳（只用来判断「是不是炸得太频繁了」） */
    private readonly hits: number[] = [];

    private retryTimer: ReturnType<typeof setTimeout> | undefined;

    static getDerivedStateFromError(error: unknown): RootErrorBoundaryState {
        return { error: error instanceof Error ? error : new Error(String(error)) };
    }

    componentDidCatch(error: unknown, info: React.ErrorInfo): void {
        // 始终记账（console + OTel/指标）—— 不管弹不弹卡
        console.error('[root-error-boundary]', error, info.componentStack);
        this.hits.push(Date.now());
        // 所有错误一律上报（DOM 不一致 → external_interference；其它 → app_error）
        reportDomIncident({ error, componentStack: info.componentStack ?? '' });
        if (shouldIgnoreError(this.hits, Date.now())) {
            // 还没炸够：安排一拍后重挂子树（自动恢复）
            this.scheduleRetry();
        } else {
            // 炸够了（恶性循环）：重渲染一次，让 render 输出兜底错误卡
            this.forceUpdate();
        }
    }

    componentWillUnmount(): void {
        if (this.retryTimer !== undefined) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
    }

    private scheduleRetry(): void {
        if (this.retryTimer !== undefined) return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            this.setState({ error: null });
        }, RETRY_DELAY_MS);
    }

    /** 兜底卡上点「重试」：清计数，重挂子树 */
    private retryNow = (): void => {
        this.hits.length = 0;
        if (this.retryTimer !== undefined) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        }
        this.setState({ error: null });
    };

    render(): React.ReactNode {
        const { error } = this.state;
        if (error === null) return this.props.children;
        // 炸得不多：非阻断的「正在自动恢复」小提示（不占屏），不把人挡在错误页
        if (shouldIgnoreError(this.hits, Date.now())) {
            return (
                <div
                    role="status"
                    data-root-error-boundary-retry
                    style={{
                        position: 'fixed',
                        top: 12,
                        right: 12,
                        maxWidth: 420,
                        padding: '8px 12px',
                        borderRadius: 8,
                        border: '1px solid var(--border, #333)',
                        background: 'var(--card, #141416)',
                        color: 'var(--card-foreground, #f5f5f5)',
                        fontSize: 12,
                        lineHeight: 1.5,
                        fontFamily: 'system-ui, -apple-system, sans-serif',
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
                </div>
            );
        }
        // 恶性循环（短时间炸够 IGNORE_LIMIT 次）：只有这时才显兜底错误卡
        return (
            <div
                role="alert"
                data-root-error-boundary
                style={{
                    position: 'fixed',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 24,
                    background: 'var(--background, #0b0b0c)',
                    color: 'var(--foreground, #f5f5f5)',
                    fontFamily: 'system-ui, -apple-system, sans-serif',
                    zIndex: 2147483647,
                }}
            >
                <div
                    style={{
                        maxWidth: 560,
                        width: '100%',
                        border: '1px solid var(--border, #333)',
                        borderRadius: 12,
                        padding: '20px 24px',
                        background: 'var(--card, #141416)',
                        color: 'var(--card-foreground, #f5f5f5)',
                        fontSize: 14,
                        lineHeight: 1.6,
                    }}
                >
                    <h1 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>界面出错了</h1>
                    <p style={{ margin: '8px 0 12px', color: 'var(--muted-foreground, #a1a1aa)' }}>
                        页面渲染连续出错，已自动重试仍恢复不了。可以点「重试」再试一次；刷新一般即可恢复，
                        草稿存在服务端不会丢。错误已记入日志。
                    </p>
                    <pre
                        style={{
                            margin: '0 0 14px',
                            padding: '8px 10px',
                            borderRadius: 8,
                            border: '1px solid var(--border, #333)',
                            background: 'var(--muted, #1c1c1f)',
                            fontSize: 12,
                            whiteSpace: 'pre-wrap',
                            wordBreak: 'break-word',
                            maxHeight: 160,
                            overflow: 'auto',
                        }}
                    >
                        {errorTextOf(error)}
                    </pre>
                    <div style={{ display: 'flex', gap: 8 }}>
                        <button
                            type="button"
                            onClick={this.retryNow}
                            style={{
                                appearance: 'none',
                                border: '1px solid var(--border, #333)',
                                background: 'transparent',
                                color: 'var(--foreground, #f5f5f5)',
                                borderRadius: 8,
                                padding: '6px 14px',
                                fontSize: 14,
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
                                borderRadius: 8,
                                padding: '6px 14px',
                                fontSize: 14,
                                cursor: 'pointer',
                            }}
                        >
                            重新加载
                        </button>
                    </div>
                </div>
            </div>
        );
    }
}
