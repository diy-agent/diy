// reduce.test.ts —— 事件归约：running / speaking 的唯一真相是服务端的 running 事件。

import { describe, expect, it } from 'vitest';
import { applyEvent, emptyState, fromSnapshot } from '../src/reduce';
import type { Item } from '../src/types';

const item = (overrides: Partial<Item> = {}): Item =>
    ({
        id: 'i1',
        seq: 1,
        turnId: 't1',
        at: 0,
        status: 'done',
        author: { id: 'b1', name: 'diy', color: '#111', role: 'bot' },
        type: 'chat',
        data: { text: 'hi' },
        ...overrides,
    }) as Item;

describe('running', () => {
    it('item 到达不会把 running 清掉（A 收尾时 B 还在说）', () => {
        let state = applyEvent(emptyState(), { kind: 'running', botIds: ['b1', 'b2'] });
        state = applyEvent(state, { kind: 'item', item: item() });
        expect(state.running).toBe(true);
        expect(state.speaking).toEqual(['b1', 'b2']);
    });

    it('running 事件是唯一出口：空列表 = 全部停下', () => {
        let state = applyEvent(emptyState(), { kind: 'running', botIds: ['b1'] });
        state = applyEvent(state, { kind: 'running', botIds: [] });
        expect(state.running).toBe(false);
        expect(state.speaking).toEqual([]);
    });
});

describe('提问的结局', () => {
    const request = { askId: 'ask-1', question: '用哪个方案？', kind: 'choice' as const, at: 0 };

    it('回答后卡片不丢：搬进 answered 并带上答案', () => {
        let state = applyEvent(emptyState(), { kind: 'ask', request });
        state = applyEvent(state, { kind: 'ask.answered', askId: 'ask-1', answer: { values: ['b'] } });

        expect(state.asks).toEqual([]);
        expect(state.answered).toHaveLength(1);
        expect(state.answered[0]?.request).toEqual(request);
        expect(state.answered[0]?.answer).toEqual({ values: ['b'] });
    });

    it('取消也留痕（卡片显示"已失效"），reason 一并带上', () => {
        let state = applyEvent(emptyState(), { kind: 'ask', request });
        state = applyEvent(state, { kind: 'ask.answered', askId: 'ask-1', cancelled: true, reason: '提问已失效' });

        expect(state.answered[0]?.cancelled).toBe(true);
        expect(state.answered[0]?.reason).toBe('提问已失效');
    });

    it('未知 askId（刷新前就答完了）不会造出半张卡片', () => {
        const state = applyEvent(emptyState(), { kind: 'ask.answered', askId: 'gone', answer: { text: 'x' } });
        expect(state.answered).toEqual([]);
    });
});

describe('快照里的 running（服务端事实）', () => {
    it('卡在等上游的一轮（没有任何流式条目）也要显示在跑', () => {
        const state = fromSnapshot({ items: [item()], deliveries: [], speaking: ['b1'] });
        expect(state.running).toBe(true);
        expect(state.speaking).toEqual(['b1']);
    });

    it('服务端说没人跑就是没人跑（空数组不被倒推覆盖）', () => {
        // 老逻辑会从这条 streaming 条目倒推出 b1，于是停止按钮挂着一个早已结束的轮次
        const state = fromSnapshot({
            items: [item({ status: 'streaming' })],
            deliveries: [],
            speaking: [],
        });
        expect(state.running).toBe(false);
        expect(state.speaking).toEqual([]);
    });

    it('老服务端不带 speaking 时退回倒推', () => {
        const state = fromSnapshot({ items: [item({ status: 'streaming' })], deliveries: [] });
        expect(state.speaking).toEqual(['b1']);
    });

    // 2026-12-13：首屏没有「在干什么」就会退化成「疑似卡住」（progress 只在事实变了时发）
    it('快照里带 progress ⇒ 首屏就有当前阶段（不等下一次事实变化）', () => {
        const state = fromSnapshot({
            items: [],
            deliveries: [],
            speaking: ['b1'],
            progress: [
                {
                    botId: 'b1',
                    turnId: 't1',
                    awaiting: 'tool:bash',
                    step: 3,
                    toolStartedAt: 1_000,
                    idleMs: 2_000,
                    alive: false,
                    stage: 'quiet',
                },
            ],
        });
        expect(state.progress['b1']).toMatchObject({
            awaiting: 'tool:bash',
            step: 3,
            toolStartedAt: 1_000,
            idleMs: 2_000,
            alive: false,
        });
    });
});

describe('轮次时刻（消息头 + 结算行读它）', () => {
    it('turn.start 先给开始时刻：不必等第一条内容到达', () => {
        const state = applyEvent(emptyState(), {
            kind: 'turn.start',
            botId: 'b1',
            turnId: 't1',
            startedAt: 1_000,
        });
        expect(state.turns['t1\u0000b1']).toEqual({ startedAt: 1_000 });
    });

    it('turn.end 补齐结局 / 结束时刻 / 用量，开始时刻仍是同一个值', () => {
        let state = applyEvent(emptyState(), {
            kind: 'turn.start',
            botId: 'b1',
            turnId: 't1',
            startedAt: 1_000,
        });
        state = applyEvent(state, {
            kind: 'turn.end',
            botId: 'b1',
            turnId: 't1',
            reason: { type: 'completed', steps: 3 },
            startedAt: 1_000,
            endedAt: 193_000,
            usage: { inputTokens: 900, outputTokens: 100 },
            toolCalls: 2,
        });
        const facts = state.turns['t1\u0000b1'];
        expect(facts?.startedAt).toBe(1_000);
        expect(facts?.endedAt).toBe(193_000);
        expect(facts?.toolCalls).toBe(2);
        expect(facts?.usage).toEqual({ inputTokens: 900, outputTokens: 100 });
        expect(facts?.reason?.type).toBe('completed');
    });

    it('老服务端不给 startedAt 时沿用 turn.start 那个（不许把开始时刻抹掉）', () => {
        let state = applyEvent(emptyState(), {
            kind: 'turn.start',
            botId: 'b1',
            turnId: 't1',
            startedAt: 1_000,
        });
        state = applyEvent(state, {
            kind: 'turn.end',
            botId: 'b1',
            turnId: 't1',
            reason: { type: 'completed' },
        });
        expect(state.turns['t1\u0000b1']?.startedAt).toBe(1_000);
    });

    it('刷新后：在跑的那几轮开始时刻来自快照（事件丢了，时间不能丢）', () => {
        const state = fromSnapshot({
            items: [item({ status: 'streaming' })],
            deliveries: [],
            speaking: ['b1'],
            runningTurns: [{ botId: 'b1', turnId: 't1', startedAt: 1_700_000_000_000 }],
        });
        expect(state.turns['t1\u0000b1']?.startedAt).toBe(1_700_000_000_000);
    });

    it('老服务端没有 runningTurns：turns 为空（UI 退回条目时刻，不报错）', () => {
        const state = fromSnapshot({ items: [item()], deliveries: [], speaking: ['b1'] });
        expect(state.turns).toEqual({});
    });

    it('已收的轮：turnSettlements 铺成 turns（刷新后结算行靠它，以前这里整行为空）', () => {
        const state = fromSnapshot({
            items: [item()],
            deliveries: [],
            turnSettlements: [
                {
                    botId: 'b1',
                    turnId: 't1',
                    turn: 1,
                    startedAt: 1_700_000_000_000,
                    endedAt: 1_700_000_192_000,
                    usage: { inputTokens: 10_000, outputTokens: 2_400 },
                    toolCalls: 7,
                    reason: { type: 'completed', steps: 3 },
                },
            ],
        });
        const facts = state.turns['t1\u0000b1'];
        expect(facts?.endedAt).toBe(1_700_000_192_000);
        expect(facts?.usage).toEqual({ inputTokens: 10_000, outputTokens: 2_400 });
        expect(facts?.toolCalls).toBe(7);
        expect(facts?.reason?.steps).toBe(3);
    });

    it('同一轮既在 turnSettlements 又在 runningTurns：以 runningTurns 为准（在跑的那轮）', () => {
        const state = fromSnapshot({
            items: [item()],
            deliveries: [],
            runningTurns: [{ botId: 'b1', turnId: 't1', startedAt: 1_700_000_500_000 }],
            turnSettlements: [{ botId: 'b1', turnId: 't1', turn: 1, startedAt: 1_700_000_000_000, endedAt: 1_700_000_100_000 }],
        });
        // 开始时刻用新值
        expect(state.turns['t1\u0000b1']?.startedAt).toBe(1_700_000_500_000);
        // `endedAt` 必须没有：续跑的是同一 turnId 的新一轮，留着旧账的话
        // TurnFooter 会一边跑一边画「完成 · …」的结算行（它已经结束了）
        expect(state.turns['t1\u0000b1']?.endedAt).toBeUndefined();
    });
});

describe('重放幂等 / 单调（快照与在途事件重放时不能回退）', () => {
    it('投递终态不被迟到的在途状态回滚（delivered 不被旧的 working 盖回）', () => {
        let state = applyEvent(emptyState(), {
            kind: 'delivery',
            delivery: { chatId: 'c1', messageId: 'm1', botId: 'b1', state: 'delivered', updatedAt: 20 },
        });
        state = applyEvent(state, {
            kind: 'delivery',
            delivery: { chatId: 'c1', messageId: 'm1', botId: 'b1', state: 'working', updatedAt: 10 },
        });
        expect(state.deliveries).toHaveLength(1);
        expect(state.deliveries[0]?.state).toBe('delivered');
    });

    it('ask.answered 对已不在 pending 的 ask（幂等重放）不改状态对象', () => {
        const state = applyEvent(emptyState(), {
            kind: 'ask',
            request: { askId: 'a1', at: 1, owner: 'b1', questions: [] } as never,
        });
        const answered = applyEvent(state, { kind: 'ask.answered', askId: 'a1', answer: { text: 'x' } } as never);
        const replay = applyEvent(answered, { kind: 'ask.answered', askId: 'a1', answer: { text: 'x' } } as never);
        expect(replay).toBe(answered);
    });

    it('旧流式文本不覆盖同 id 的更完整文本（chat / reasoning）', () => {
        let state = emptyState();
        state = applyEvent(state, {
            kind: 'item',
            item: item({ id: 'c1', status: 'streaming', data: { text: '最终完整回答' } } as never),
        });
        state = applyEvent(state, {
            kind: 'item',
            item: item({ id: 'c1', status: 'streaming', data: { text: '最终' } } as never),
        });
        const chat = state.items[0]!;
        expect(chat.type === 'chat' ? chat.data.text : '').toBe('最终完整回答');

        let reasoningState = applyEvent(emptyState(), {
            kind: 'item',
            item: {
                ...item(),
                id: 'r1',
                type: 'reasoning',
                status: 'streaming',
                data: { text: '想了一千字', chars: 5 },
            } as never,
        });
        reasoningState = applyEvent(reasoningState, {
            kind: 'item',
            item: {
                ...item(),
                id: 'r1',
                type: 'reasoning',
                status: 'streaming',
                data: { text: '想', chars: 1 },
            } as never,
        });
        const reasoning = reasoningState.items[0]!;
        expect(reasoning.type === 'reasoning' ? reasoning.data.text : '').toBe('想了一千字');
    });
});

describe('streaming → 终态：不比内容长度（Work #341）', () => {
    // 2027-01-01 用户报：轮次已完成，消息尾部光标仍常闪。
    // 根因：大工具输出 done 时被外置（不带 result、只有 output.preview），比在途流式累加的
    // result 短 → isStale 按长度判「旧」→ 丢弃 done → 工具条目永远 streaming → 整条回复 streaming。
    it('streaming tool（有 result）→ done（外置：无 result，只有 output.preview）不被丢弃', () => {
        const streaming = item({
            id: 'tool-c1',
            type: 'tool',
            status: 'streaming',
            data: { name: 'bash', args: {}, result: '流式已出的正文……', state: 'running' },
        } as never);
        const done = item({
            id: 'tool-c1',
            type: 'tool',
            status: 'done',
            data: {
                name: 'bash',
                args: {},
                state: 'ok',
                output: {
                    ref: 'runs/tool/2027-01-01/room/tool-c1.txt',
                    bytes: 9000,
                    lines: 10,
                    truncated: true,
                    preview: { head: 'h', tail: 't' },
                },
            },
        } as never);
        let state = applyEvent(emptyState(), { kind: 'item', item: streaming });
        state = applyEvent(state, { kind: 'item', item: done });
        const tool = state.items[0]!;
        expect(tool.status).toBe('done');
        expect(tool.type === 'tool' ? 'result' in tool.data : false).toBe(false);
    });

    it('同档仍防回滚：done 后迟到的 streaming 被丢（不会把光标带回来）', () => {
        let state = applyEvent(emptyState(), {
            kind: 'item',
            item: item({ id: 'c1', status: 'done', data: { text: '全部正文' } } as never),
        });
        state = applyEvent(state, {
            kind: 'item',
            item: item({ id: 'c1', status: 'streaming', data: { text: '全部正文' } } as never),
        });
        expect(state.items[0]?.status).toBe('done');
    });
});
