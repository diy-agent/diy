// turn-exits.test.ts —— 「一轮从开到收」的每条出口，一条场景一条断言。
//
// 为什么按出口写（2026-11-29，##43 turn-scenario）：`end-reason.ts` 有 9 种收尾类型，
// 之前它们的测试散在 session / chat 各处，且只断言「类型对不对」；没有一条测试回答
// **「这条出口走完之后，这个席位在我眼里是什么样」**。而后者才是用户能看到的东西
// （侧栏红不红、面板里算不算「要你看」）。
//
// 所以每条都用同一个链路断言三件事：
//   轮次怎么结束 → 落到什么 outcome（`outcomeOfFact`，与侧栏同一判据）→ 席位相位（`botPhaseOf`）

// ⚠️ 多 bot 用例已退役（2026-12-13，u269 批 1）：一房一 bot（u246）之后「一房多 bot / 开会」
// 这个前提不存在 —— `BotRuntime.members()` 现在恒为单元素。这些 `it.skip` 留着当**行为参考**，
// 等真做会议（多 bot 群聊）时按 `Bot` 的多实例编排重建；别直接删了当没发生过。

import { describe, expect, it } from 'vitest';

import { botPhaseOf, needsAttentionOutcome, type BotOutcome } from '@diy-agent/protocol';


import type { AgentEvent } from '@diy-agent/agent';
import { BOT_A, HUMAN, makeChat, sleep, waitFor } from './support/harness';

const turnEndOf = (events: Array<{ kind: string; reason?: { type: string } }>) =>
    events.find((event) => event.kind === 'turn.end') as { reason: { type: string } } | undefined;

/**
 * 出口类型 → 席位结局。这就是生产里 `end-reason` 落 notice/error、再由
 * `bot-status.outcomeOfFact` 读回来的那套映射（那儿有自己的测试）。
 * 这里显式写一遍，是为了让「这条出口走完，席位该显示什么」在本文件里一眼可见 ——
 * 不必顺着 turnLookup 的落库细节去推。
 */
const OUTCOME_OF_EXIT: Readonly<Record<string, BotOutcome | undefined>> = {
    completed: 'done',
    'max-tokens': 'truncated',
    'max-steps': 'max-steps',
    filtered: 'filtered',
    'tool-mismatch': 'tool-mismatch',
    error: 'failed',
    unknown: 'failed', // 未知按错误处理（end-reason 的铁律 1）
    interrupted: 'interrupted',
    stalled: 'interrupted', // BotOutcome 里没有 stalled：卡死与被打断一样「没有正常说完」
};

/** 这条出口走完之后，席位相位应该是什么（`botPhaseOf` 吃的是结局，不是出口类型） */
function phaseAfter(exitType: string): { outcome: BotOutcome | undefined; attention: boolean; state: string } {
    const outcome = OUTCOME_OF_EXIT[exitType];
    const attention = needsAttentionOutcome(outcome);
    return { outcome, attention, state: botPhaseOf({ running: false, asking: false, outcome }) };
}

/** 造一条自定义 run：只发这几条事件（第一条 run.started 自动补） */
function runOf(events: AgentEvent[]) {
    return async function* () {
        yield* [{ seq: 0, type: 'run.started', turnId: 'turn', messageId: 'm' } as AgentEvent, ...events];
    };
}

const say = async (h: ReturnType<typeof makeChat>) => {
    /*
     * 直接等 `say()` 自己收尾（它在轮次结束时 resolve）。
     *
     * 以前这里是「发出去 → `waitFor(!busy, 2000)` → 再 await」：那 2 秒既没必要
     * （刚 fire 的那一下 busy 可能还没置起来，waitFor 立刻返回、等于空转），
     * 又会在机器忙的时候真的撞上限 —— 2026-12-10 全量跑 `./sha.sh test all` 时
     * 就是这条偶发红（单跑必过）。等 `say` 自己就够了。
     */
    await h.chat.say({ text: '干点活', author: HUMAN });
};

describe('轮次的每条出口（领域场景）', () => {
    it('正常说完 → completed → 席位回到 idle', async () => {
        const h = await makeChat({ reply: () => '好了' });
        await say(h);

        expect(turnEndOf(h.events)?.reason.type).toBe('completed');
        const after = phaseAfter(turnEndOf(h.events)!.reason.type);
        expect(after.outcome).toBe('done');
        expect(after.attention).toBe(false);
        expect(after.state).toBe('idle');
    });

    it('撞输出上限 → max-tokens → 可继续（要你看，但不是故障）', async () => {
        const h = await makeChat({
            run: runOf([
                { seq: 1, type: 'text.delta', messageId: 'm', delta: '说到一半' } as AgentEvent,
                { seq: 2, type: 'run.finished', turnId: 'turn', finishReason: 'length', steps: 1, maxOutputTokens: 100 } as AgentEvent,
                { seq: 3, type: 'run.completed', turnId: 'turn' } as AgentEvent,
            ]),
        });
        await say(h);

        expect(turnEndOf(h.events)?.reason.type).toBe('max-tokens');
        const after = phaseAfter(turnEndOf(h.events)!.reason.type);
        expect(after.outcome).toBe('truncated');
        expect(after.state).toBe('needs-attention');
    });

    it('撞步数上限 → max-steps → 可继续', async () => {
        const h = await makeChat({
            run: runOf([
                { seq: 1, type: 'text.delta', messageId: 'm', delta: '干到一半' } as AgentEvent,
                { seq: 2, type: 'run.finished', turnId: 'turn', finishReason: 'max-steps', steps: 20, maxOutputTokens: 0 } as AgentEvent,
                { seq: 3, type: 'run.completed', turnId: 'turn' } as AgentEvent,
            ]),
        });
        await say(h);

        expect(turnEndOf(h.events)?.reason.type).toBe('max-steps');
        const after = phaseAfter(turnEndOf(h.events)!.reason.type);
        expect(after.outcome).toBe('max-steps');
        expect(after.state).toBe('needs-attention');
    });

    it('上游报错 → error → 需要人处理', async () => {
        const h = await makeChat({
            run: runOf([{ seq: 1, type: 'run.failed', turnId: 'turn', message: '网关 500' } as AgentEvent]),
        });
        await say(h);

        expect(turnEndOf(h.events)?.reason.type).toBe('error');
        const after = phaseAfter(turnEndOf(h.events)!.reason.type);
        expect(after.outcome).toBe('failed');
        expect(after.state).toBe('needs-attention');
    });

    it('流没收尾就停 → unknown（按错误处理，不假装完成）', async () => {
        const h = await makeChat({
            run: runOf([{ seq: 1, type: 'text.delta', messageId: 'm', delta: '半句' } as AgentEvent]),
        });
        await say(h);

        expect(turnEndOf(h.events)?.reason.type).toBe('unknown');
        const after = phaseAfter(turnEndOf(h.events)!.reason.type);
        expect(after.outcome).toBe('failed'); // unknown 按错误处理（end-reason 的铁律 1）
        expect(after.state).toBe('needs-attention');
    });

    it('人按停 → interrupted → 不计入「要你看」（用户自己干的）', async () => {
        const h = await makeChat({ hang: true });
        const running = h.chat.say({ text: '跑着', author: HUMAN });
        await waitFor(async () => h.chat.busy());
        h.chat.cancel();
        await running;

        expect(turnEndOf(h.events)?.reason.type).toBe('interrupted');
        const after = phaseAfter(turnEndOf(h.events)!.reason.type);
        expect(after.outcome).toBe('interrupted');
        expect(after.attention).toBe(false); // ← 2026-11-29 修：不再一直红着
        expect(after.state).toBe('idle');
    });

    it('空产出就停（finish=stop 但一个字没有）→ unknown，不是完成', async () => {
        const h = await makeChat({
            run: runOf([
                { seq: 1, type: 'run.finished', turnId: 'turn', finishReason: 'stop', steps: 1, maxOutputTokens: 0 } as AgentEvent,
                { seq: 2, type: 'run.completed', turnId: 'turn' } as AgentEvent,
            ]),
        });
        await say(h);

        expect(turnEndOf(h.events)?.reason.type).toBe('unknown');
        expect(phaseAfter(turnEndOf(h.events)!.reason.type).attention).toBe(true);
    });

    it('轮次跑着的时候：相位是 running，哪怕上一轮是错的', async () => {
        const h = await makeChat({ hang: true });
        const running = h.chat.say({ text: '这轮跑着', author: HUMAN });
        await waitFor(async () => h.chat.busy());
        // 上一次结局假装是 failed（在同一席位的历史里）
        expect(botPhaseOf({ running: true, asking: false, outcome: 'failed' })).toBe('running');
        h.chat.cancel();
        await running;
    });

    it('每轮收尾都落一行轮级事实（侧栏/面板都靠它，不靠 turn.end 广播）', async () => {
        const h = await makeChat({ reply: () => '好' });
        await say(h);
        await sleep(5);
        // 正常完成不产 notice（`endFooterOf(completed)` 返回 undefined）—— 这是刻意的：
        // 正常收尾靠 turn_facts 的结算行，不往历史里塞噪音。
        expect(h.items().filter((item) => item.type === 'notice' || item.type === 'error')).toHaveLength(0);
        // 而 turn_facts 里有这一轮的结算（耗时 / 步数 / token）
        expect(h.store.turnSettlements('chat:1')).toHaveLength(1);
    });

    it.skip('', async () => {
        const h = await makeChat({ reply: (bot) => `${bot.name} 在` });
        await h.chat.say({ text: '@notes 看一下', author: HUMAN });
        await waitFor(async () => !h.chat.busy());
        expect(h.runs).toEqual(['notes']);
        // 只有被叫的那只产生了投递；diy 那边一条都不该有
        const diyRows = (await h.chat.deliveries()).filter((delivery) => delivery.botId === BOT_A.id);
        expect(diyRows).toHaveLength(0);
    });
});
