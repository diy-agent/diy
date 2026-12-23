// root-error-boundary.tsx —— 根级错误边界：渲染 / 提交期抛错不再让整页变黑屏。
//
// 背景（2026-12-23 用户报「打 / 时黑屏，刷新就好」、同日 /task/… 又报 removeChild）：
// 这两条都是 React 提交阶段抛的 DOM NotFoundError（insertBefore / removeChild：节点不在父节点里）。
// 根因查实（同日）：**第三方 Chrome 扩展（豆包 AI 助手）用 Range.surroundContents 把页面文本节点
// 搬进自己的 span、2 秒后又搬回来**，React 记着的父子关系就对不上了 —— 不是我们自己的 DOM 操作。
// 没有错误边界时 React 把整棵树卸掉 → <div id="root"> 变空 → dark 主题下就是一片黑。
//
// 2026-12-23 用户：「这种第三方的我们又控制不了，不要影响当前app」——所以只记日志，不弹卡。
//   · **DOM 不一致类**（isDomMismatchError）：**只记日志，不动页面** —— 第三方脚本我们管不了，也没必要
//     为它把人挡在错误页（不弹卡、不重挂、不刷页）。继续渲染子树，人该干什么干什么。
//     （同一时间窗里反复炸才认输，见 IGNORE_* —— 那是真出了恶性循环。）
//   · 其它错误：依然显示错误卡（一句人话 + 错误消息 + 「重新加载」）—— 这是不让人看黑屏的最后防线。
//
// 样式写内联：错误可能发生在应用 CSS / 组件没挂全的时候，不能依赖它们。

import * as React from 'react';

import { isDomMismatchError } from './lib/dom-forensics';
import { reportDomIncident } from './lib/dom-incidents';
import { reportError } from './lib/monitor';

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
/** 一个时间窗内同一个 DOM 不一致错误最多无视几次；超了才当真的崩了（显错误卡） */
export const IGNORE_LIMIT = 3;

/**
 * 这条错误要不要「只记日志、不动页面」（纯函数，便于测）。
 *
 * 是 DOM 不一致 + 时间窗内还没炸够 IGNORE_LIMIT 次 → 无视；否则当真的崩了（显错误卡）。
 */
export function shouldIgnoreMismatch(error: unknown, hits: readonly number[], now: number): boolean {
    if (!isDomMismatchError(error)) return false;
    return hits.filter((at) => now - at < IGNORE_WINDOW_MS).length < IGNORE_LIMIT;
}

export class RootErrorBoundary extends React.Component<{ children: React.ReactNode }, RootErrorBoundaryState> {
    state: RootErrorBoundaryState = { error: null };

    /** DOM 不一致错误的时间戳（只用来判断「是不是炸得太频繁了」） */
    private readonly hits: number[] = [];

    static getDerivedStateFromError(error: unknown): RootErrorBoundaryState {
        return { error: error instanceof Error ? error : new Error(String(error)) };
    }

    componentDidCatch(error: unknown, info: React.ErrorInfo): void {
        // 始终记账（console + OTel/指标）—— 不管弹不弹卡
        console.error('[root-error-boundary]', error, info.componentStack);
        if (isDomMismatchError(error)) {
            this.hits.push(Date.now());
            // DOM 不一致：取证 → 分级 →（确认外部干扰才提示用户）+ OTel/指标
            const incident = reportDomIncident({ error, componentStack: info.componentStack ?? '' });
            // 来源不明可能是我们自己的 bug：照旧进 Bugsink（Sentry）供 debug；外部干扰不混进去
            if (incident.attribution !== 'external_interference') {
                reportError(error, {
                    boundary: 'root',
                    attribution: incident.attribution,
                    source: incident.source,
                    componentStack: info.componentStack ?? '',
                });
            }
            return;
        }
        reportError(error, { boundary: 'root', componentStack: info.componentStack ?? '' });
    }

    render(): React.ReactNode {
        const { error } = this.state;
        // DOM 不一致：第三方动的手，不挡人、不改页面 —— 照常渲染子树
        if (error === null || shouldIgnoreMismatch(error, this.hits, Date.now())) return this.props.children;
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
                        页面渲染时抛了未捕获的错误，已被根错误边界拦下（不会整页黑屏）。刷新一般即可恢复，
                        草稿存在服务端不会丢。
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
        );
    }
}
