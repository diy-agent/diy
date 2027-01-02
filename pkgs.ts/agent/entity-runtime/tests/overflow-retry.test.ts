// overflow-retry.test.ts —— 超窗 400 的自愈路径（2026-11-27 实证的洞）。
//
// 现场：压缩只在**轮首**判一次，200 步的轮次能把请求从 20 万堆到 100 万，网关回
// `context_length_exceeded`；旧行为把它当普通 400 ⇒ 整轮作废，且失败步已落 transcript
// ⇒ 下一轮起步即爆。这里锁两条：
//   · 认得出 ⇒ 压一次、整轮重发，用户看不到那条英文报错，也看不到「超窗失败」条目；
//   · 认不出 / 压完还超 ⇒ 只报一次中文结论（不重试、不重复报）。

import { describe, expect, it } from 'vitest';

import type { RunOptions } from '@diy-agent/agent';
import { BASE_BACKOFF_MS, DEFAULT_MAX_STEPS, MAX_RETRIES, simpleCompactor } from '@diy-agent/agent';
import { TurnEngine, type SessionDeps, type SessionEvent, type Turn } from '@diy-agent/agent';
import type { AgentEvent, Bot, Item } from '@diy-agent/agent';
import { testPricing, testProviderStrategies } from './support/inject';

const BOT: Bot = { id: 'chat:1', name: 'diy', color: '#111', persona: '', homeChatId: 'chat:1', modelKey: 'm' };
/** agent 层已经把上游原文翻成了人话（`friendlyError(isContextOverflow)`），session 拿到的就是它 */
const OVERFLOW =
    '这次请求的上下文超过了模型窗口，自动压缩后仍然装不下。换一个窗口更大的模型，或在这个房间里开一个新会话。';

/** 一份能真的压出东西的种子：早期一轮里有工具调用 + 大输出（`SessionDeps.seed` 是个工厂） */
const SEED: NonNullable<ReturnType<NonNullable<SessionDeps['seed']>>> = {
    entries: [
        { message: { role: 'user' as const, content: '早期WorkItem' }, origin: 'public' as const, turn: 1 },
        {
            message: {
                role: 'assistant' as const,
                content: [{ type: 'tool-call' as const, toolCallId: 't1', toolName: 'read', input: {} }],
            },
            origin: 'self' as const,
            turn: 1,
        },
        {
            message: {
                role: 'tool' as const,
                content: [
                    {
                        type: 'tool-result' as const,
                        toolCallId: 't1',
                        toolName: 'read',
                        output: { type: 'text' as const, value: '工具输出'.repeat(500) },
                    },
                ],
            },
            origin: 'self' as const,
            turn: 1,
        },
        {
            message: { role: 'assistant' as const, content: [{ type: 'text' as const, text: '结论：已修复' }] },
            origin: 'self' as const,
            turn: 1,
        },
        { message: { role: 'user' as const, content: '最新一句' }, origin: 'public' as const, turn: 2 },
    ],
};

interface Harness {
    session: TurnEngine;
    runs: RunOptions['messages'][];
    items: Item[];
    events: SessionEvent[];
}

/** 前 `overflowTimes` 次开跑吐带 `overflow` 的 run.failed，之后正常收尾 */
function makeSession(overflowTimes: number, opts: { overflowFlag?: boolean; partialOutput?: boolean } = {}): Harness {
    const runs: RunOptions['messages'][] = [];
    const items: Item[] = [];
    const events: SessionEvent[] = [];
    let turn = 0;

    const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
        const turnId = input.turnId ?? 'turn';
        runs.push(input.messages);
        yield { seq: 1, type: 'run.started', turnId, messageId: `msg-${runs.length}` };
        if (runs.length <= overflowTimes) {
            // 超窗发生在**跑到一半**（这是真实形态：轮内第 N 步才超）：
            // 先把这一步的产出播出去（工具结果进了时间线 / 落了库），再被网关拒。
            if (opts.partialOutput === true) {
                yield {
                    seq: 1,
                    type: 'tool.started',
                    turnId,
                    toolCallId: 'c1',
                    name: 'echo',
                    args: {},
                };
                input.onStepTranscript?.([
                    { role: 'assistant', content: [{ type: 'text', text: '跑到一半' }] },
                    { role: 'user', content: '工具结果' },
                ]);
            }
            yield {
                seq: 2,
                type: 'run.failed',
                turnId,
                // 判据在 agent 层；这里模拟它把事实带上来（overflowFlag=false 用来锁「别认成超窗」）
                message: OVERFLOW,
                ...(opts.overflowFlag === false ? {} : { overflow: true as const }),
            };
            return;
        }
        yield { seq: 2, type: 'text.delta', messageId: `msg-${runs.length}`, delta: `reply-${runs.length}` };
        input.onStepTranscript?.([{ role: 'assistant', content: [{ type: 'text', text: `reply-${runs.length}` }] }]);
        yield {
            seq: 3,
            type: 'run.finished',
            turnId,
            finishReason: 'stop',
            steps: 1,
            maxOutputTokens: input.maxOutputTokens ?? 0,
        };
        yield { seq: 4, type: 'run.completed', turnId };
    } as (input: RunOptions) => AsyncIterable<AgentEvent>;

    const session = new TurnEngine({
        pricing: testPricing,
        providerStrategies: testProviderStrategies,
        bot: BOT,
        modelKey: 'm',
        seed: () => SEED,
        windowTokens: 1_000_000,
        compactor: simpleCompactor,
        allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
        maxSteps: DEFAULT_MAX_STEPS,
        maxRetries: MAX_RETRIES,
        stallRetryBackoffMs: BASE_BACKOFF_MS,
        run,
    });
    session.subscribe((event) => {
        events.push(event);
        if (event.type === 'item') items.push(event.item);
    });
    return { session, runs, items, events };
}

describe('超窗自愈', () => {
    it('第一次超窗 ⇒ 压一次并整轮重发，最终成功且用户看不到那句英文', async () => {
        const h = makeSession(1);
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        // 真的重发了（同一 turn 跑了两次）
        expect(h.runs).toHaveLength(2);
        // 重发的那次历史更短（压缩生效了）
        expect(h.runs[1]!.length).toBeLessThan(h.runs[0]!.length);
        // 超窗压缩同样走「保留 0 轮 + 找回记忆自查」：旧历史折叠掉、请求带自查指令
        expect(JSON.stringify(h.runs[0])).toContain('早期WorkItem');
        const retried = JSON.stringify(h.runs[1]);
        expect(retried).toContain('已折叠');
        expect(retried).toContain('压缩已完成');
        expect(retried).toContain('上下文已压缩');
        expect(retried).not.toContain('早期WorkItem');
        // Work #350：自查指令去 digest（预取摘要）—— 不给「最近上下文」，改用 history.* 自己找回
        expect(retried).not.toContain('【系统预取的最近上下文】');
        expect(retried).toContain('api.history.timeline');
        // 超窗那条错误**不进时间线**：整轮是成功的；压段重跑是过程，也不落房间条目
        expect(h.items.some((item) => item.type === 'error')).toBe(false);
        expect(h.items.some((item) => item.type === 'notice')).toBe(false);
        // 收尾是正常完成，不是失败
        const end = h.events.find((event) => event.type === 'turn.end');
        expect(end !== undefined && end.type === 'turn.end' && end.result.failed).toBe(false);
    });

    it('一直超且压不动 ⇒ 自己刹车（压不出东西就不再试）', async () => {
        // SEED 只有两轮：第一次 force 压缩能丢掉早期那轮，第二次就没得可丢了
        // ⇒ `dropped === 0` 是「再发也是同一个超窗」的判据，此时**必须**停手，
        // 否则会把同一份压不动的历史连发 5 次，白烧 5 次摘要调用。
        const h = makeSession(6);
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        const errors = h.items.filter((item) => item.type === 'error');
        expect(errors).toHaveLength(1);
        expect(JSON.stringify(errors[0])).toContain('超过了模型窗口');
        expect(JSON.stringify(errors[0])).not.toContain('maximum context length');
        // 压到压不动为止：远小于「预算是 5 次」的 6 次重发
        expect(h.runs.length).toBeLessThan(6);
        // 但确实试过不止一次（第一次压成功、第二次才发现压不动）
        expect(h.runs.length).toBeGreaterThan(1);
    });

    it('超窗重试也记进 retries（与网络错同一套可见机制，2026-12-06）', async () => {
        const h = makeSession(1);
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        const retries = h.events.filter((event) => event.type === 'retry');
        expect(retries).toHaveLength(1);
        expect(retries[0]!.type === 'retry' && retries[0]!.retry.code).toBe('context/overflow');
        // 超窗不等（等待对「请求太大」毫无帮助）：delayMs = 0，UI 上不显示倒计时
        expect(retries[0]!.type === 'retry' && retries[0]!.retry.delayMs).toBe(0);
        const end = h.events.find((event) => event.type === 'turn.end');
        expect(end !== undefined && end.type === 'turn.end' && end.result.retries?.used).toBe(1);
    });

    it('没有 overflow 事实的 400 ⇒ 不压缩、不重试（别的 400 不该走这条路）', async () => {
        const h = makeSession(1, { overflowFlag: false });
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        expect(h.runs).toHaveLength(1);
        expect(h.items.some((item) => item.type === 'error')).toBe(true);
    });

    it('跑到一半才超窗：不回退已发生的产出（不重复播、不白烧推理）', async () => {
        const h = makeSession(1, { partialOutput: true });
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        expect(h.runs).toHaveLength(2);
        // 第一次已经播出去的产出**跟着进**重试的 prompt（而不是被清空重跑）
        expect(JSON.stringify(h.runs[1])).toContain('跑到一半');
        expect(JSON.stringify(h.runs[1])).toContain('工具结果');
        // 时间线上那一步的工具条目只有一条（没有因为重试再播一遍）
        // 注意：同一条目的 running → done 是两次 emit，所以按 id 去重再数
        const toolItems = h.items.filter((item) => item.type === 'tool');
        expect(new Set(toolItems.map((item) => item.id)).size).toBe(1);
        // 整轮收尾是成功
        expect(h.items.some((item) => item.type === 'error')).toBe(false);
    });
});
