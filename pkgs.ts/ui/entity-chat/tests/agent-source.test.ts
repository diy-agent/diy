// agent-source.test.ts —— diy2 会话状态 ↔ 通用 agent 协议 的适配层（批 18 / u56）。

import { describe, expect, it, vi } from 'vitest';

import type { AttachmentRef, ConversationState, Item } from '@diy-agent/chat-core';

import {
    createDiy2AgentClient,
    diffAgentEvents,
    toAgentItem,
    toAgentSnapshot,
    toDiy2AskAnswer,
} from '../src/agent-source';

const state = (patch: Partial<ConversationState> = {}): ConversationState => ({
    items: [],
    deliveries: [],
    asks: [],
    answered: [],
    seq: 0,
    running: false,
    speaking: [],
    turns: {},
    progress: {},
    retrying: {},
    ...patch,
});

const author = { id: 'human:me', name: '我', color: '#123456', role: 'human' as const };

describe('toAgentItem：diy2 Item → 通用 AgentItem（域字段进 data）', () => {
    it('chat：正文 → text；skills / 信封字段进 data', () => {
        const item: Item = {
            id: 'i-1',
            seq: 1,
            at: 1000,
            turn: 2,
            turnId: 't-1',
            status: 'done',
            author,
            scope: 'public',
            type: 'chat',
            data: { text: '你好', skills: [{ name: 'demo', desc: '演示技能' }] },
        };
        const mapped = toAgentItem(item);
        expect(mapped).toMatchObject({ id: 'i-1', seq: 1, at: 1000, type: 'chat', status: 'done', text: '你好' });
        expect(mapped.author).toMatchObject({ id: 'human:me', name: '我', role: 'human' });
        expect(mapped.data?.['turnId']).toBe('t-1');
        expect(mapped.data?.['turn']).toBe(2);
        expect(mapped.data?.['scope']).toBe('public');
        expect(mapped.data?.['skills']).toEqual([{ name: 'demo', desc: '演示技能' }]);
    });

    it('reasoning：正文 → text；chars / truncated 进 data', () => {
        const item: Item = {
            id: 'r-1',
            seq: 2,
            at: 1100,
            turnId: 't-1',
            status: 'done',
            type: 'reasoning',
            data: { text: '先想想', chars: 1200, truncated: true },
        };
        const mapped = toAgentItem(item);
        expect(mapped.type).toBe('reasoning');
        expect(mapped.text).toBe('先想想');
        expect(mapped.data?.['chars']).toBe(1200);
        expect(mapped.data?.['truncated']).toBe(true);
    });

    it('notice：正文 → text；kind / job / compact 原样进 data（不再把 text 塞回 data）', () => {
        const job = { run: 'r1', state: 'exited', exitCode: 0 };
        const item: Item = {
            id: 'n-1',
            seq: 3,
            at: 1200,
            turnId: 't-1',
            status: 'done',
            type: 'notice',
            data: { text: '作业完成', kind: 'job-done', job },
        };
        const mapped = toAgentItem(item);
        expect(mapped.text).toBe('作业完成');
        expect(mapped.data?.['kind']).toBe('job-done');
        expect(mapped.data?.['job']).toEqual(job);
        expect(mapped.data?.['text']).toBeUndefined();
    });

    it('tool：name / args / result / state 原样进 data，不设 text', () => {
        const item: Item = {
            id: 'tool-1',
            seq: 4,
            at: 1300,
            turnId: 't-1',
            status: 'done',
            type: 'tool',
            data: { name: 'bash', args: { command: 'pwd' }, result: { stdout: '/tmp' }, state: 'ok', durationMs: 12 },
        };
        const mapped = toAgentItem(item);
        expect(mapped.type).toBe('tool');
        expect(mapped.text).toBeUndefined();
        expect(mapped.data).toMatchObject({
            name: 'bash',
            args: { command: 'pwd' },
            result: { stdout: '/tmp' },
            state: 'ok',
            durationMs: 12,
        });
    });

    it('error：message → text；facts 进 data', () => {
        const facts = { class: 'rate-limit', retryable: true };
        const item: Item = {
            id: 'e-1',
            seq: 5,
            at: 1400,
            turnId: 't-1',
            status: 'failed',
            type: 'error',
            data: { message: '过载', facts: facts as never },
        };
        const mapped = toAgentItem(item);
        expect(mapped.type).toBe('error');
        expect(mapped.text).toBe('过载');
        expect(mapped.data?.['message']).toBe('过载');
        expect(mapped.data?.['facts']).toEqual(facts);
    });
});

describe('toAgentSnapshot：ConversationState → AgentSnapshot', () => {
    it('items 映射 + 域状态进 state + running / truncated 透传', () => {
        const snap = toAgentSnapshot(
            state({
                seq: 7,
                running: true,
                truncated: true,
                totalItems: 100,
                items: [
                    {
                        id: 'i-1',
                        seq: 1,
                        at: 1,
                        turnId: 't-1',
                        status: 'done',
                        type: 'chat',
                        data: { text: '在吗' },
                    },
                ],
                deliveries: [
                    { chatId: 'c1', messageId: 'i-1', botId: 'bot', state: 'delivered', updatedAt: 1 },
                ],
                asks: [
                    {
                        askId: 'a1',
                        questions: [{ id: 'q1', question: '选哪个？', kind: 'choice', options: [] }],
                        at: 2,
                    },
                ],
            }),
            'c1',
        );
        expect(snap.threadId).toBe('c1');
        expect(snap.seq).toBe(7);
        expect(snap.running).toBe(true);
        expect(snap.truncated).toBe(true);
        expect(snap.totalItems).toBe(100);
        // ask 也映射成条目（无 turnId → 追加末尾）
        expect(snap.items.map((item) => item.id)).toEqual(['i-1', 'ask-a1']);
        expect((snap.state?.['deliveries'] as unknown[] | undefined) ?? []).toHaveLength(1);
        expect((snap.state?.['asks'] as unknown[] | undefined) ?? []).toHaveLength(1);
    });
});

describe('diffAgentEvents：两次快照对账出通用事件', () => {
    const chat = (text: string, at = 1): Item => ({
        id: 'i-1',
        seq: 1,
        at,
        turnId: 't-1',
        status: 'done',
        type: 'chat',
        data: { text },
    });

    it('新条目 → item 事件；未变 → 无事件', () => {
        const prev = toAgentSnapshot(state(), 'c1');
        const next = toAgentSnapshot(state({ seq: 1, items: [chat('你好')] }), 'c1');
        const events = diffAgentEvents(prev, next);
        expect(events.some((event) => event.type === 'item' && event.item.id === 'i-1')).toBe(true);
        expect(diffAgentEvents(next, next)).toEqual([]);
    });

    it('条目变更 → 再发一条 item（upsert 语义）', () => {
        const a = toAgentSnapshot(state({ seq: 1, items: [chat('第一版')] }), 'c1');
        const b = toAgentSnapshot(state({ seq: 1, items: [chat('第二版')] }), 'c1');
        const events = diffAgentEvents(a, b);
        const items = events.filter((event) => event.type === 'item');
        expect(items.length).toBe(1);
        expect(items[0]?.type === 'item' && items[0].item.text).toBe('第二版');
    });

    it('running 翻边 → run.started / run.finished；域状态变了 → state 事件', () => {
        const idle = toAgentSnapshot(state(), 'c1');
        const busy = toAgentSnapshot(state({ running: true, seq: 2, speaking: ['bot'] }), 'c1');
        const started = diffAgentEvents(idle, busy).map((event) => event.type);
        expect(started).toContain('run.started');
        const finished = diffAgentEvents(busy, idle).map((event) => event.type);
        expect(finished).toContain('run.finished');
        expect(finished).toContain('state');
    });
});

describe('toDiy2AskAnswer：通用回答 → diy2 AskAnswer', () => {
    it('数组 → values；对象 → fields；标量 → text；undefined 跳过', () => {
        const answer = toDiy2AskAnswer({
            q1: ['x', 'y'],
            q2: { name: '阿三', count: 3 },
            q3: '自由文本',
            q4: 42,
            q5: undefined,
        });
        expect(answer.answers).toEqual([
            { id: 'q1', values: ['x', 'y'] },
            { id: 'q2', fields: { name: '阿三', count: '3' } },
            { id: 'q3', text: '自由文本' },
            { id: 'q4', text: '42' },
        ]);
    });
});

describe('createDiy2AgentClient：AgentClient（snapshot / post / watch / cancel）', () => {
    function fakeSource(stateRef: { current: ConversationState }) {
        const listeners = new Set<() => void>();
        const send = vi.fn(async () => {});
        const stop = vi.fn();
        const cancel = vi.fn();
        return {
            send,
            stop,
            cancel,
            emit: () => {
                for (const listener of listeners) listener();
            },
            source: {
                get: () => stateRef.current,
                subscribe: (listener: () => void) => {
                    listeners.add(listener);
                    return () => listeners.delete(listener);
                },
                send,
                stop,
                cancel,
            },
        };
    }

    const chat = (text: string): Item => ({
        id: 'i-1',
        seq: 1,
        at: 1,
        turnId: 't-1',
        status: 'done',
        type: 'chat',
        data: { text },
    });

    it('snapshot → 当前会话映射；post user.message → source.send；run.cancel → stop；cancel → cancel', async () => {
        const stateRef = { current: state({ seq: 1, items: [chat('在吗')] }) };
        const fake = fakeSource(stateRef);
        const answerAsk = vi.fn(async () => {});
        const client = createDiy2AgentClient(
            { conversation: () => fake.source, answerAsk },
            'c1',
        );
        const snap = await client.snapshot('c1');
        expect(snap.threadId).toBe('c1');
        expect(snap.items[0]?.text).toBe('在吗');

        await client.post({ threadId: 'c1', command: { type: 'user.message', text: '你好' } }, () => {});
        expect(fake.send).toHaveBeenCalledWith('你好');

        await client.post({ threadId: 'c1', command: { type: 'run.cancel' } }, () => {});
        expect(fake.stop).toHaveBeenCalled();

        await client.post(
            { threadId: 'c1', command: { type: 'ask.answer', askId: 'a1', answer: { q1: ['x'] } } },
            () => {},
        );
        expect(answerAsk).toHaveBeenCalledWith('c1', 'a1', { answers: [{ id: 'q1', values: ['x'] }] });

        await client.cancel?.('c1');
        expect(fake.cancel).toHaveBeenCalled();
    });

    it('不支持的命令 / 未注入的动作 → 明确抛错', async () => {
        const stateRef = { current: state() };
        const fake = fakeSource(stateRef);
        const client = createDiy2AgentClient({ conversation: () => fake.source }, 'c1');
        await expect(
            client.post({ threadId: 'c1', command: { type: 'skill.load', name: 'demo' } }, () => {}),
        ).rejects.toThrow(/不支持命令/);
        await expect(
            client.post({ threadId: 'c1', command: { type: 'compact', keepTurns: 2 } }, () => {}),
        ).rejects.toThrow(/没有注入 compact/);
        await expect(
            client.post({ threadId: 'c1', command: { type: 'ask.answer', askId: 'a1', answer: {} } }, () => {}),
        ).rejects.toThrow(/没有注入 answerAsk/);
    });

    it('附件：带 attachments 的 user.message 透传 source.send；putAttachment / readAttachment 挂客户端', async () => {
        const stateRef = { current: state() };
        const send = vi.fn(async (_text: string, _attachments?: unknown) => {});
        const ref = {
            id: 'att-1',
            displayName: '图.png',
            mime: 'image/png',
            bytes: 12,
            kind: 'image',
        } as unknown as AttachmentRef;
        const putAttachment = vi.fn(async () => ref);
        const readAttachment = vi.fn(async () => ({ base64: 'AA==', mime: 'image/png' }));
        const source = {
            get: () => stateRef.current,
            subscribe: () => () => {},
            send,
            stop: () => {},
            cancel: () => {},
            putAttachment,
            readAttachment,
        };
        const client = createDiy2AgentClient({ conversation: () => source }, 'c1');
        expect(client.putAttachment).toBeTypeOf('function');
        expect(client.readAttachment).toBeTypeOf('function');
        const input = { bytes: new Uint8Array([1]), name: '图.png', mime: 'image/png', source: 'pick' as const };
        const uploaded = await client.putAttachment!(input);
        expect(uploaded).toBe(ref);
        expect(putAttachment).toHaveBeenCalledWith(input);
        await client.readAttachment!(uploaded);
        expect(readAttachment).toHaveBeenCalledWith(ref);
        await client.post(
            { threadId: 'c1', command: { type: 'user.message', text: '', attachments: [uploaded] } },
            () => {},
        );
        expect(send).toHaveBeenCalledWith('', [uploaded]);
    });

    it('没有 putAttachment / readAttachment 的会话源 → 客户端不挂附件方法（UI 自动禁用入口）', () => {
        const fake = fakeSource({ current: state() });
        const client = createDiy2AgentClient({ conversation: () => fake.source }, 'c1');
        expect(client.putAttachment).toBeUndefined();
        expect(client.readAttachment).toBeUndefined();
    });

    it('watch：会话源变化 → 对账出 item 事件（同 id 再变再发）', () => {
        const stateRef = { current: state() };
        const fake = fakeSource(stateRef);
        const client = createDiy2AgentClient({ conversation: () => fake.source }, 'c1');
        const events: { type: string; item?: unknown }[] = [];
        const dispose = client.watch?.('c1', (event) => events.push(event));
        expect(dispose).toBeTypeOf('function');

        stateRef.current = state({ seq: 1, items: [chat('第一版')] });
        fake.emit();
        stateRef.current = state({ seq: 1, items: [chat('第二版')] });
        fake.emit();
        stateRef.current = state({ seq: 1, items: [chat('第二版')] });
        fake.emit();

        const itemEvents = events.filter((event) => event.type === 'item');
        expect(itemEvents.map((event) => event.item).filter(Boolean).length).toBeGreaterThanOrEqual(0);
        expect(events.filter((event) => event.type === 'item').length).toBe(2);
        dispose?.();
    });
});

describe('ask 映射：ConversationState.asks / answered → type=ask 的 AgentItem（阶段 1e）', () => {
    const chatItem = (text: string): Item => ({
        id: 'i-1',
        seq: 1,
        at: 1,
        turnId: 't1',
        status: 'done',
        type: 'chat',
        data: { text },
    });
    const request = {
        askId: 'a1',
        owner: 'bot',
        toolCallId: 'call-1',
        turnId: 't1',
        at: 1234,
        questions: [
            {
                id: 'q1',
                question: '选哪个？',
                kind: 'choice' as const,
                options: [{ value: 'x', label: 'X' }],
                allowFreeform: true,
                note: '背景说明',
            },
        ],
        note: '整批背景',
    };

    it('待答提问 → pending 的 ask 条目，插在同一 turnId 的那一轮之后（data 保留域字段）', () => {
        const snap = toAgentSnapshot(
            state({
                seq: 2,
                items: [chatItem('先看看')],
                asks: [request],
            }),
            'c1',
        );
        const asks = snap.items.filter((item) => item.type === 'ask');
        expect(asks.length).toBe(1);
        const ask = asks[0]!;
        expect(ask.id).toBe('ask-a1');
        expect(ask.status).toBe('pending');
        expect(ask.data?.['askId']).toBe('a1');
        expect(ask.data?.['owner']).toBe('bot');
        expect(ask.data?.['toolCallId']).toBe('call-1');
        expect(ask.data?.['turnId']).toBe('t1');
        const agentAsk = ask.data?.['ask'] as { id: string; questions: { id: string; question: string; kind: string; options?: unknown[] }[] };
        expect(agentAsk.id).toBe('a1');
        expect(agentAsk.questions[0]).toMatchObject({ id: 'q1', question: '选哪个？', kind: 'choice' });
        expect(agentAsk.questions[0]?.options?.length).toBe(1);
        // 排在那一轮条目之后（同一 turnId 的最后一条 chat 之后）
        expect(snap.items.map((item) => item.id)).toEqual(['i-1', 'ask-a1']);
    });

    it('已答提问 → status done，data.answer 为扁平回答 map', () => {
        const snap = toAgentSnapshot(
            state({
                items: [],
                answered: [
                    {
                        request,
                        answer: { answers: [{ id: 'q1', values: ['x'] }] },
                        at: 2000,
                    },
                ],
            }),
            'c1',
        );
        const ask = snap.items.find((item) => item.id === 'ask-a1')!;
        expect(ask.status).toBe('done');
        expect(ask.at).toBe(2000);
        expect(ask.data?.['answer']).toEqual({ q1: ['x'] });
    });

    it('无 turnId（时间线里找不到那一轮）的 ask 追加在末尾', () => {
        const loose = { ...request, askId: 'a2', turnId: undefined };
        const snap = toAgentSnapshot(state({ items: [chatItem('hi')], asks: [loose] }), 'c1');
        expect(snap.items.map((item) => item.id)).toEqual(['i-1', 'ask-a2']);
    });
});
