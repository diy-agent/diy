// compact.ts —— 历史压缩的纯函数：保留最近 keepTurns 轮 chat 对话，更早的 chat 折叠为一条摘要条目。
//
// 非 chat 条目（reasoning / tool / step / notice / ask…）原样保留在摘要后（保持原序）——
// 压缩只折叠「模型看的历史对话」，执行视图的审计记录不丢。

import type { AgentItem } from '@diy-agent/agent-protocol';

export interface CompactOptions {
    /** 保留最近几轮（一轮 = 一条 human chat 及其后的 chat 条目）；缺省 2 */
    keepTurns?: number;
}

export interface CompactResult {
    items: AgentItem[];
    /** 被折叠掉的 chat 条目数（0 = 没动） */
    dropped: number;
}

function isChat(item: AgentItem): boolean {
    return item.type === 'chat';
}

export function compactItems(items: readonly AgentItem[], options: CompactOptions = {}): CompactResult {
    const keepTurns = Math.max(0, options.keepTurns ?? 2);
    const chatItems = items.filter(isChat);
    const humanIndices: number[] = [];
    chatItems.forEach((item, index) => {
        if (item.author?.role === 'human') humanIndices.push(index);
    });
    const keepFrom =
        keepTurns === 0
            ? chatItems.length
            : humanIndices.length > keepTurns
              ? humanIndices[humanIndices.length - keepTurns]!
              : 0;
    const keptChat = new Set(chatItems.slice(keepFrom));
    const dropped = chatItems.length - keptChat.size;
    if (dropped === 0) return { items: [...items], dropped: 0 };

    const summary: AgentItem = {
        id: `compact-${String(items.length)}-${String(keepTurns)}`,
        seq: 0,
        at: Date.now(),
        type: 'compact',
        status: 'done',
        text: `更早的 ${String(dropped)} 条消息已折叠`,
        data: { dropped, keepTurns, humanTurns: humanIndices.length },
    };
    const rest = items.filter((item) => !isChat(item) || keptChat.has(item));
    return { items: [summary, ...rest], dropped };
}
