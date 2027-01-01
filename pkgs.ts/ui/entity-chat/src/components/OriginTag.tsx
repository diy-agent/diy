// OriginTag —— 跨房间消息的「来自 X」标签（2026-12-01）。
//
// 为什么不是正文前缀：前缀会被模型当正文复述、压缩改写两下就没了，界面也没法从文本里
// 可靠拆出来做跳转。来源现在是条目上的 `origin` 字段，这里只负责画成可点的一小块。
//
// 点击 = 切到来源房间。定位到具体那条消息（`origin.itemId`）还没做 —— 需要先有
// 「按 itemId 滚动到消息」的通用能力（同房间的 askJump 已经有了，跨房间要先加载那边）。
//
// ⚠ 来源房间可能是 worker 会话（`type='worker'`，不进 `chat.list`）：裸 `navigate`
// 会被 isKnown 当坏地址落回原地（2027-01-01 用户报「点不动」）。不在列表里的走
// `openLinkedChat`（`chat.get` → extraChats → navigate）。

import { chatAddressOf } from '../address';
import { expectLocate } from '../originLocate';
import { actions, chatOf } from '../store';

export function OriginTag({ origin }: { origin: { chatId: string; roomId?: string; name?: string; itemId?: string } }) {
    // 旧数据只有 `roomId` 键（Room → Chat 之前落库）；读端双认
    const chatId = origin.chatId ?? origin.roomId ?? '';
    const label = origin.name ?? chatId;
    return (
        <button
            type="button"
            className="mb-1 text-xs text-muted-foreground hover:text-foreground"
            title={`从房间「${label}」转来的（${chatId}）—— 点一下跳过去`}
            onClick={() => {
                // 有具体条目就登记「到了那边滚到它」（取走即焚）
                if (origin.itemId !== undefined) expectLocate(chatId, origin.itemId);
                // 列表里的房间（chats / works / extraChats）直接导航；不在列表里的
                // （worker 会话）走 openLinkedChat 先 chat.get 再导航。
                if (chatOf(chatId) !== undefined) {
                    actions.navigate(chatAddressOf({ id: chatId }));
                    return;
                }
                void actions.openLinkedChat(chatId);
            }}
        >
            ← 来自 {label}
        </button>
    );
}
