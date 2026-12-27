// mention-hover.ts —— 输入框里 chip 的悬停卡片找候选（纯函数，便于单测）。
//
// 单独成文件、不放 composer.tsx：composer.tsx 只留组件导出，非组件导出会让
// plugin-react 的 consistent-components-exports 失效 → 改一次就整页刷新（批 29 u90 踩过）。
import type { MentionCandidate } from '@diy-agent/chat-core';

/**
 * 按 chip 上的 `data-mention-kind` / `data-mention-id` 找候选（2026-12-22 批 31 修改要求：
 * 批 `#B31` / WorkItem `#W89` 这类 chip 悬停也要出卡片；原先只查 `@` 的 task/project 候选）。
 * 两套候选合起来找（`@` 候选先、`#` 候选后）；找不到返回 undefined —— 不假装认得。
 */
export function hoverCandidateOf(
    candidates: readonly MentionCandidate[],
    refCandidates: readonly MentionCandidate[],
    kind: string | undefined,
    id: string | undefined,
): MentionCandidate | undefined {
    if (kind === undefined || id === undefined) return undefined;
    return (
        candidates.find((item) => item.kind === kind && item.id === id) ??
        refCandidates.find((item) => item.kind === kind && item.id === id)
    );
}
