// originLocate —— 跨房间跳转的「到了那边滚到哪条」的壳层通道（2026-12-01）。
//
// 和 askJump 同一类问题：切房间是壳层的事（`actions.navigate`），而「滚到某条消息」
// 只有表面知道（列表是窗口化的，得先渲染出来）。所以这里只存一个**待办**：
// 跳之前记下 (roomId → 来源 itemId)，目标房间渲染完一轮后取走并执行。
//
// 为什么用 Map 而不是 URL 参数：地址（NavAddress）是「你在哪」的事实，一次性动作塞进去
// 会污染分享链接与后退历史；这只是一次性意图，取走即焚。

const pending = new Map<string, string>();

/** 跳转**之前**登记：到了 `roomId` 要滚到 `itemId` 那条 */
export function expectLocate(roomId: string, itemId: string): void {
    pending.set(roomId, itemId);
}

/** 目标房间渲染后取走（取走即焚：只生效一次） */
export function takeLocate(roomId: string): string | undefined {
    const itemId = pending.get(roomId);
    pending.delete(roomId);
    return itemId;
}
