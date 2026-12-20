// journal-repair.ts —— 会话日志的**纯修复函数**（悬空 tool-call 补齐）。
//
// 为什么单独一个文件（2026-12-20，T3 u2 后半）：`repairDanglingToolCalls` 原来是
// session-journal.ts 的一部分，而 session-journal（node:fs / node:sqlite）从
// `@diy-agent/agent` 的 `.` 入口可达；turn-engine（仍在 `.` 入口）要调它，于是
// `.` 入口被连带拖进 node:fs。这段逻辑本身只用 Messenger 的纯数据（TranscriptEntry），
// 不碰文件 —— 挪出来放这里，session-journal 与 turn-engine 各自 import 同一份。
//
// 这里**不许 import node:***（不许再引回 session-journal）—— 否则 `.` 入口又危险了。

import type { TranscriptEntry } from './compaction';

/**
 * 悬空的 tool-call：扫一遍条目，给**有调用、没有结果**的调用补一条 `error-text`。
 *
 * 插入位置 = 该 assistant 消息后面连续的 tool 消息之后（尽量贴近调用本身；AI SDK
 * 要求 tool-call 后跟 tool-result，补在文件末尾在多数 provider 上也能过，但位置越准越好）。
 *
 * ⚠️ **必须是全量修复，不能只看「最后一轮」**（2026-12-08 实证，房间 46 被永久卡死）：
 * 这个函数原来只在 `openTurn !== undefined`（最后一轮未闭合）时才被调。可悬空调用一旦
 * 落进一个**已经闭合**的轮里，就再也不会被碰 —— 于是之后每一轮都带着它去发请求，
 * 每一轮都在 `convertToLanguageModelPrompt` 抛 `AI_MissingToolResultsError`。
 * 现场（`~/.diy2/sessions/bot-01a2227a…jsonl`，checkpoint turn 459）：turn 457 的一条
 * `bash` tool-call 没有结果，而那一轮的 checkpoint 已经写了 `closedTurnId`。
 * 所以：**任何一次 load 都全量扫**，与「最后一轮是否闭合」无关。
 *
 * 幂等：已经有结果的调用一个字节都不改，所以重复 load 不会越补越多。
 */
export function repairDanglingToolCalls(
    entries: readonly TranscriptEntry[],
    turn?: number,
): TranscriptEntry[] {
    /** 全表已有的结果（一次扫完）：
     * 为什么不用「assistant 后面连续 role==='tool' 的那几条」——
     * 一个 tool-call 的结果可能被下一轮的公共条目（user）隔开（现场就是这样：
     * idx 93 assistant、idx 94 已经是 user 了）。按相邻判会漏掉**其实配上了**的调用，
     * 然后给它补一条假的 error-text，等于把真结果盖掉。 */
    const resolved = new Set<string>();
    for (const entry of entries) for (const id of toolResultsOf(entry)) resolved.add(id);

    const out: TranscriptEntry[] = [];
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        out.push(entry);
        const calls = toolCallsOf(entry);
        if (calls.length === 0) continue;
        const missing = calls.filter((call) => !resolved.has(call.id));
        if (missing.length === 0) continue;
        // 补上之后算「已解决」，免得同一条被后面的循环再补一次
        for (const call of missing) resolved.add(call.id);
        out.push({
            origin: 'self',
            ...(turn === undefined ? {} : { turn: (entry.turn ?? turn) }),
            message: {
                role: 'tool',
                content: missing.map((call) => ({
                    type: 'tool-result',
                    toolCallId: call.id,
                    toolName: call.name,
                    output: {
                        type: 'error-text',
                        value: '这次工具调用没有返回结果（进程在它执行期间退出过）：结局未知。不要自动重试有副作用的操作，先确认现场。',
                    },
                })),
            },
        });
    }
    return out;
}

export function toolCallsOf(entry: TranscriptEntry): Array<{ id: string; name: string }> {
    const { message } = entry;
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return [];
    const out: Array<{ id: string; name: string }> = [];
    for (const part of message.content) {
        if (part.type === 'tool-call') out.push({ id: part.toolCallId, name: part.toolName });
    }
    return out;
}

export function toolResultsOf(entry: TranscriptEntry): string[] {
    const { message } = entry;
    if (message.role !== 'tool' || !Array.isArray(message.content)) return [];
    const out: string[] = [];
    for (const part of message.content) {
        if (part.type === 'tool-result') out.push(part.toolCallId);
    }
    return out;
}
