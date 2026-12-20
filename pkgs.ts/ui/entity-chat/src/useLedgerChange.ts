// useLedgerChange —— 账本 / 批次变更的推送订阅（2026-12-20，u39）。
//
// 以前账本页靠 5 秒轮询（useRequirementBoard / useRequirementBatches / useRequirementText / 存储面板各自
// setInterval；后台标签页还会被浏览器节流）。服务端现在把「账本写了」挂在 store 写钩子上，经房间事件流
// 广播 `{ kind: 'ledger.changed' }`（30ms 合并同一 tick 的多次写）；这里订它：
//   · `ledger.changed` → onChange()（调用方重拉对应 RPC）；
//   · `ready` → 也 onChange()（StreamHub 首次订阅 / 重连都会发，填平断线期间漏的事件）。
// 没有 watch 的传输层（单测 mock / 旧客户端）什么都不订 —— 调用方自己保证挂载时先拉一次。
import * as React from 'react';

import { diy2 } from './store';

export function useLedgerChange(chatId: string, onChange: () => void, enabled = true): void {
    const cb = React.useRef(onChange);
    cb.current = onChange;
    React.useEffect(() => {
        if (!enabled) return;
        const off = diy2.watch?.(chatId, (event) => {
            if (event.kind === 'ledger.changed' || event.kind === 'ready') cb.current();
        });
        return off;
    }, [chatId, enabled]);
}
