// root-error-boundary.tsx —— 根级错误边界：渲染 / 提交期抛错不再让整页变黑屏。
//
// 背景（2026-12-23 用户报「打 / 时黑屏，刷新就好」）：ta 的黑屏 tab 里 React 提交阶段抛了
//   NotFoundError: Failed to execute 'insertBefore' on 'Node':
//     The node before which the new node is to be inserted is not a child of this node.
// 没有错误边界时 React 把整棵树卸掉 → <div id="root"> 变空 → dark 主题下就是一片黑。
// 这里兜住：显示一句人话 + 错误消息 + 「重新加载」按钮（草稿在服务端，不丢）；
// 同时 reportError（monitor 的 Sentry 上报——DSN 通了就进 Bugsink）。
//
// 样式写内联：错误可能发生在应用 CSS / 组件没挂全的时候，不能依赖它们。

import * as React from 'react';

import { reportError } from './lib/monitor';

interface RootErrorBoundaryState {
    readonly error: Error | null;
}

/** 错误 → 一行可读文案（给界面 / 测试用） */
export function errorTextOf(error: unknown): string {
    if (error instanceof Error) return error.message === '' ? error.name : `${error.name}: ${error.message}`;
    return String(error);
}

export class RootErrorBoundary extends React.Component<{ children: React.ReactNode }, RootErrorBoundaryState> {
    state: RootErrorBoundaryState = { error: null };

    static getDerivedStateFromError(error: unknown): RootErrorBoundaryState {
        return { error: error instanceof Error ? error : new Error(String(error)) };
    }

    componentDidCatch(error: unknown, info: React.ErrorInfo): void {
        reportError(error, { boundary: 'root', componentStack: info.componentStack ?? '' });
        console.error('[root-error-boundary]', error, info.componentStack);
    }

    render(): React.ReactNode {
        const { error } = this.state;
        if (error === null) return this.props.children;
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
