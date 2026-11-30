// ErrorBar —— 会话级错误（传输 / 加载失败）的**行内**样子（错误卡三档里的 inline）。
//
// 为什么不再手写 div：三档（inline / card / banner）必须长同一套样子 —— 手写一份 =
// 颜色、间距、图标各一处，改一处漏两处（2026-11-30 统一到 `ErrorCard`）。
// 位置也固定：贴着它出问题的区域上沿（消息区顶部），因为它说的是「这块没取到」，
// 不是「某一轮对话失败了」（那个走 card 密度）。

import { Button } from '@diy-agent/ui-shadcn';

import { ErrorCard } from './ErrorCard';

export function ErrorBar({ error, onRetry }: { error?: string; onRetry?: () => void }) {
    if (error === undefined || error === '') return null;

    return (
        <ErrorCard
            density="inline"
            message={error}
            action={
                onRetry === undefined ? undefined : (
                    <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={onRetry}
                        className="shrink-0 border-destructive/40 text-destructive hover:bg-destructive/15"
                    >
                        重试
                    </Button>
                )
            }
        />
    );
}
