// next-request.ts —— 「下一次请求」预估全文 + 基线全文（同一预估链，只差下一步增量 / 草稿）。
//
// 2026-12-18 用户：上次回复不该算新增，输入框里的字应该拼进下一次请求。
// 旧口径拿内容仓「上一次实际请求」当基线 —— 那份停在请求发出前，必然把上一轮回复显示成新增。
// 现在基线由同一条预估链生成「当前上下文（不含下一步变量增量与草稿）」：
//   · previous（基线）：当前 transcript（已含上一轮回复）对应的请求全文；
//   · next（预估）：同一份上下文 + 下一步变量增量 + 输入框未发送草稿。
// 两边序列化口径相同（`JSON.stringify(…, null, 2)`），界面直接做文本 diff。

import type { NextRequestPreview } from '@diy-agent/protocol';
import type { NextRequestEstimate } from '@diy-agent/entity-runtime';

/** 「下一次请求」预估全文 + 当前上下文基线全文 */
export async function nextRequestPreview(opts: {
    chatId: string;
    botId?: string;
    estimate: NextRequestEstimate;
    baseline: NextRequestEstimate;
}): Promise<NextRequestPreview> {
    const base = {
        ok: true,
        chatId: opts.chatId,
        ...(opts.botId === undefined ? {} : { botId: opts.botId }),
        at: opts.estimate.at,
        modelKey: opts.estimate.modelKey,
        running: opts.estimate.running,
        next: { text: opts.estimate.text },
        previous: { at: opts.baseline.at, text: opts.baseline.text },
    };
    return opts.estimate.note === undefined ? base : { ...base, note: opts.estimate.note };
}
