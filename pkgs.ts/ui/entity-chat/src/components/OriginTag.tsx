// OriginTag —— 跨房间消息的「来自 X」标签（2026-12-01）。
//
// 为什么不是正文前缀：前缀会被模型当正文复述、压缩改写两下就没了，界面也没法从文本里
// 可靠拆出来做跳转。来源现在是条目上的 `origin` 字段，这里只负责画成可点的一小块。
//
// 点击 = 切到来源房间。定位到具体那条消息（`origin.itemId`）还没做 —— 需要先有
// 「按 itemId 滚动到消息」的通用能力（同房间的 askJump 已经有了，跨房间要先加载那边）。

import { roomAddressOf } from '../address';
import { actions } from '../store';

export function OriginTag({ origin }: { origin: { roomId: string; name?: string; itemId?: string } }) {
    const label = origin.name ?? origin.roomId;
    return (
        <button
            type="button"
            className="mb-1 text-xs text-muted-foreground hover:text-foreground"
            title={`从房间「${label}」转来的（${origin.roomId}）—— 点一下跳过去`}
            onClick={() => actions.navigate(roomAddressOf({ id: origin.roomId }))}
        >
            ← 来自 {label}
        </button>
    );
}
