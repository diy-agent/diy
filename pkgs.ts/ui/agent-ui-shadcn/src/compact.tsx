// compact.tsx —— shadcn 皮肤的压缩面板：显示上下文占用（tokens / window / 百分比）+ 手动压缩按钮。
//
// 数据来自 agent-ui 的 `useAgent().contextUsage`（context.usage 事件归约）；
// 组件不依赖 Provider，可独立渲染（SSR / 面板）。

import type { ReactNode } from 'react';

import { Button, cn } from '@diy-agent/ui-shadcn';

export interface CompactPanelProps {
    /** 上下文占用 tokens（最后一步 inputTokens；缺省 = 未知） */
    tokens?: number;
    /** 模型窗口大小 tokens（缺省 = 不显示百分比） */
    windowTokens?: number;
    /** 传了才显示「压缩上下文」按钮；点击调 onCompact(2) */
    onCompact?: (keepTurns?: number) => void | Promise<void>;
    /** 压缩进行中（按钮禁用） */
    busy?: boolean;
    className?: string;
}

/** 上下文占用 + 压缩按钮面板 */
export function CompactPanel({ tokens, windowTokens, onCompact, busy, className }: CompactPanelProps): ReactNode {
    const pct =
        tokens !== undefined && windowTokens !== undefined && windowTokens > 0
            ? Math.max(0, Math.min(100, Math.round((tokens / windowTokens) * 100)))
            : undefined;
    return (
        <div
            className={cn('flex flex-wrap items-center gap-2 text-xs text-muted-foreground', className)}
            data-compact-panel
            data-tokens={tokens ?? ''}
        >
            {tokens === undefined ? (
                <span className="agent-compact-unknown">上下文未知</span>
            ) : (
                <span className="agent-compact-usage">
                    上下文占用 {tokens} / {windowTokens ?? '?'} tokens{pct === undefined ? '' : `（${String(pct)}%）`}
                </span>
            )}
            {onCompact !== undefined ? (
                <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy === true}
                    onClick={() => void onCompact(2)}
                >
                    压缩上下文
                </Button>
            ) : null}
        </div>
    );
}
