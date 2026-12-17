// next-request.ts —— 「下一次请求」预估全文 + 上一次实际请求全文（编辑器文本 diff 与 bot 校验共用）。
//
// 只有两份文本，不再拆 system / tools / messages 指标：
//   · next（预估）：`BotRuntime.nextRequestEstimate().text` —— 与 streamText → openai-compatible
//     同一套消息 / 工具转换链生成的 pretty JSON（形状 `{model?, system?, messages, tools?}`）；
//   · previous（上一次实际请求）：内容仓最新一轮最后一步的 `stepOf.body`，**同形 pretty JSON**
//     （`stepOf` 把 system 从消息里提出成顶层 system 字段）。
// 两边序列化口径相同（`JSON.stringify(…, null, 2)`），所以界面可以直接做 VS Code 式文本 diff；
// bot 拿同一份 JSON 文本校验。

import type { NextRequestPreview } from '@diy-agent/protocol';
import type { NextRequestEstimate } from '@diy-agent/entity-runtime';

import { listSteps } from './content-store';
import { resolveTurn, stepOf } from './traces-read';

/** 上一次实际请求（内容仓最新一轮最后一步）；没有就给出原因 */
export async function lastRequestOf(
    home: string,
    chatId: string,
): Promise<{ turnId: string; seq: number; at: string; text: string } | { note: string }> {
    const resolved = resolveTurn({ home, chatId });
    if (resolved.turnId === undefined) return { note: resolved.note };
    const steps = await listSteps(home, resolved.turnId);
    const last = [...steps].sort((a, b) => a.seq - b.seq).at(-1);
    if (last === undefined) {
        return { note: `最新一轮 ${resolved.turnId} 在内容仓里没有请求记录（可能已轮换或早于正文仓上线）` };
    }
    const step = await stepOf({ home, turnId: resolved.turnId, seq: last.seq });
    if (!step.ok || typeof step.body !== 'string') {
        return { note: step.reason ?? '上一次请求读不出来' };
    }
    return {
        turnId: resolved.turnId,
        seq: last.seq,
        at: new Date(last.at).toISOString(),
        text: step.body,
    };
}

/** 「下一次请求」预估全文 + 上一次实际请求全文 */
export async function nextRequestPreview(opts: {
    home: string;
    chatId: string;
    botId?: string;
    estimate: NextRequestEstimate;
}): Promise<NextRequestPreview> {
    const previous = await lastRequestOf(opts.home, opts.chatId);
    const base = {
        ok: true,
        chatId: opts.chatId,
        ...(opts.botId === undefined ? {} : { botId: opts.botId }),
        at: opts.estimate.at,
        modelKey: opts.estimate.modelKey,
        running: opts.estimate.running,
        next: { text: opts.estimate.text },
    };
    if ('note' in previous) {
        const note = opts.estimate.note ?? previous.note;
        return { ...base, ...(note === '' ? {} : { note }) };
    }
    return {
        ...base,
        previous,
        ...(opts.estimate.note === undefined ? {} : { note: opts.estimate.note }),
    };
}
