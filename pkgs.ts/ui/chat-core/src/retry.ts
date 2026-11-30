// retry.ts —— 「重发这一轮」要的那句话从哪来。
//
// 失败卡上的「重试」= 把**这一轮人说的话**再发一遍（不是重放工具调用、不是回滚历史）：
// 上游 429 / 连接超时 / 停摆这类失败，重发同一句是唯一有意义的动作。
//
// 归属：消息列表在 chat-core 里就是 `TimelineEntry[]`，所以「往前找最近一条 user」这件事
// 放在这里 —— 两面（shadcn / 以后的其它面）都该拿到同一句，不能各找各的。

import type { TimelineEntry } from './timeline';

/** 一条条目的正文（text part 拼起来）—— 与 surface 里的拼法一致 */
function textOf(entry: TimelineEntry): string {
    return entry.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('').trim();
}

/**
 * 某条 bot 消息之前**最近一条人话**的正文（重发用）。
 *
 * 找不到（历史被裁到只剩 bot 消息 / 老数据）返回 `undefined` —— 调用方据此**不显示重试按钮**：
 * 给一个点了没反应的按钮，比没有按钮更糟。
 */
export function retryTextOf(entries: readonly TimelineEntry[], key: string): string | undefined {
    const index = entries.findIndex((entry) => entry.key === key);
    if (index < 0) return undefined;
    for (let i = index - 1; i >= 0; i -= 1) {
        const entry = entries[i]!;
        if (entry.kind !== 'user') continue;
        const text = textOf(entry);
        // 只有附件、没有文字的那一轮：重发会把图丢了 —— 宁可不出按钮（说清楚在 title 里）
        return text === '' ? undefined : text;
    }
    return undefined;
}
