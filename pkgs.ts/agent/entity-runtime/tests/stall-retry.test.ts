// stall-retry.test.ts —— 首包停摆的自愈路径（2026-11-29 实测定下的口径）。
//
// 现场：`idleMs=120s` 被用在了首包上（opencode-go 实测 ttfb 96.5s / 120.3s，就是被它掐掉的），
// 而首包超时那一刻模型**一个字都没发出去** —— 这种失败重发一次就好，不该整轮作废。
// 这里锁四条：
//   · `phase='first'` 且没交过东西 ⇒ 退避后重发，用户看到一条通知、看不到失败；
//   · `phase='stream'`/`tool'`（已经吐过字 / 工具在跑） ⇒ **不重试**，照旧判死（重试会重复输出）；
//   · 首包超时但这一次尝试已经交过东西（多步轮次的第 N 步） ⇒ **不重试**（重发会出现两遍话）；
//   · 重试用尽 ⇒ 只报一次结论，不会无限转。

import { describe, expect, it } from 'vitest';

import type { RunOptions } from '../src/agent';
import { BotSession, type SessionDeps, type SessionEvent, type Turn } from '../src/session';
import type { AgentEvent, Bot, Item } from '../src/types';

const BOT: Bot = { id: 'bot:a', name: 'diy', color: '#111', persona: '', homeRoomId: 'room:1', modelKey: 'm' };

/** agent 层 `stallMessage()` 的产物（session 只读这条人话，不重算） */
const STALL = '上游停摆：请求发出后一直没有收到任何数据（已等 300s），本轮已中止 —— 这是超时判定，不是你的操作问题；重发一次即可，反复出现请换模型或检查网关。';

interface Stall {
    phase: 'first' | 'stream' | 'tool';
    waitedMs: number;
    toolName?: string;
}

interface Harness {
    session: BotSession;
    runs: RunOptions['messages'][];
    items: Item[];
    events: SessionEvent[];
}

/**
 * 前 `stalls.length` 次开跑按给定剧本吐带 `stall` 的 `run.failed`，之后正常收尾。
 *
 * `beforeStall` 用来模拟「这一次尝试已经交过东西」（多步轮次的第 N 步才首包超时）。
 */
function makeSession(stalls: Stall[], opts: { beforeStall?: 'text' | 'tool' } = {}): Harness {
    const runs: RunOptions['messages'][] = [];
    const items: Item[] = [];
    const events: SessionEvent[] = [];
    let turn = 0;

    const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
        const turnId = input.turnId ?? 'turn';
        runs.push(input.messages);
        yield { seq: 1, type: 'run.started', turnId, messageId: `msg-${runs.length}` };
        const stall = stalls[runs.length - 1];
        if (stall !== undefined) {
            if (opts.beforeStall === 'text') {
                yield { seq: 1, type: 'text.delta', messageId: `msg-${runs.length}`, delta: '先说一句' };
            }
            if (opts.beforeStall === 'tool') {
                yield { seq: 1, type: 'tool.started', turnId, toolCallId: 'c1', name: 'echo', args: {} };
            }
            yield { seq: 2, type: 'run.failed', turnId, message: STALL, stall };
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

    const deps: SessionDeps = {
        bot: BOT,
        modelKey: 'm',
        windowTokens: 1_000_000,
        allocateTurn: (): Turn => ({ turn: ++turn, turnId: `turn-${turn}` }),
        // 测试不等退避：等的是「别连打网关」，跟判据无关
        stallRetryBackoffMs: 0,
        run,
    };
    const session = new BotSession(deps);
    session.subscribe((event) => {
        events.push(event);
        if (event.type === 'item') items.push(event.item);
    });
    return { session, runs, items, events };
}

/** 条目里带的机器可读 kind（`stall-retry` / `stalled` / `context-overflow` …），没带就是 undefined */
function noticeKind(item: Item): string | undefined {
    return (item as { data?: { kind?: string } }).data?.kind;
}

describe('首包停摆自愈', () => {
    it('首包超时且没交过东西 ⇒ 重发一次即成功，用户看不到失败', async () => {
        const h = makeSession([{ phase: 'first', waitedMs: 300_000 }]);
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        expect(h.runs).toHaveLength(2);
        // 没有任何产出被播出去过 ⇒ 重试的 prompt 里不该有「上一把的半句话」
        expect(JSON.stringify(h.runs[1])).not.toContain('先说一句');
        // 失败条目不进时间线，只留一条「已重新发起」的通知
        expect(h.items.some((item) => item.type === 'error')).toBe(false);
        const notice = h.items.find((item) => item.type === 'notice');
        expect(notice).toBeDefined();
        expect(JSON.stringify(notice)).toContain('stall-retry');
        const end = h.events.find((event) => event.type === 'turn.end');
        expect(end !== undefined && end.type === 'turn.end' && end.result.failed).toBe(false);
    });

    it('流中/工具停摆 ⇒ 不重试（重试会重复输出、重复副作用）', async () => {
        for (const phase of ['stream', 'tool'] as const) {
            const h = makeSession([{ phase, waitedMs: 60_000, ...(phase === 'tool' ? { toolName: 'bash' } : {}) }]);
            await h.session.post({ messageId: 'm1', text: '继续干活' });

            expect(h.runs, `phase=${phase}`).toHaveLength(1);
            // 收尾是 `stalled`（看门狗的超时判定）：一条 notice 说「失联了」，没有重试通知
            expect(h.items.some((item) => noticeKind(item) === 'stalled'), `phase=${phase}`).toBe(true);
            expect(h.items.some((item) => noticeKind(item) === 'stall-retry'), `phase=${phase}`).toBe(false);
        }
    });

    it('首包超时但这一次已经交过东西（多步轮次第 N 步）⇒ 不重试', async () => {
        const h = makeSession([{ phase: 'first', waitedMs: 300_000 }], { beforeStall: 'text' });
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        // 已经吐过字还重发，时间线上会出现同一段话两遍 —— 宁可按停摆收尾
        expect(h.runs).toHaveLength(1);
        expect(h.items.some((item) => noticeKind(item) === 'stall-retry')).toBe(false);
        expect(h.items.some((item) => noticeKind(item) === 'stalled')).toBe(true);
    });

    it('首包一直超时 ⇒ 只重试两次就停手（总长 = 300s × 3 封顶）', async () => {
        const h = makeSession([
            { phase: 'first', waitedMs: 300_000 },
            { phase: 'first', waitedMs: 300_000 },
            { phase: 'first', waitedMs: 300_000 },
        ]);
        await h.session.post({ messageId: 'm1', text: '继续干活' });

        // 1 次 + 2 次重试 = 3 次，然后就停手
        expect(h.runs).toHaveLength(3);
        // 两次重试各留一条通知，最后一次落成 `stalled` 的结论（不是一般错误）
        expect(h.items.filter((item) => noticeKind(item) === 'stall-retry')).toHaveLength(2);
        const stalled = h.items.filter((item) => noticeKind(item) === 'stalled');
        expect(stalled).toHaveLength(1);
        expect(JSON.stringify(stalled[0])).toContain('失联');
    });
});
