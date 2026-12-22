// agent-adapter.test.ts —— BotRuntime → AgentAdapter（批 18 / u57 第二刀）。

import { describe, expect, it } from 'vitest';

import type { AgentEvent, AgentItem } from '@diy-agent/agent-protocol';

import {
    botAskToAgentAsk,
    botItemToAgentItem,
    createBotRuntimeAgentAdapter,
    createBotRuntimeAgentStore,
} from '../src/agent-adapter';
import { BOT_A, makeChat, waitFor } from './support/harness';

describe('botItemToAgentItem：diy2 Item → 通用 AgentItem', () => {
    it('chat / reasoning / notice / tool / error 都映射；域字段进 data', async () => {
        const chat = botItemToAgentItem({
            id: 'i-1',
            seq: 1,
            at: 100,
            turnId: 't-1',
            status: 'done',
            type: 'chat',
            author: { id: 'bot:a', name: 'a', color: '#123', role: 'bot' },
            data: { text: '你好' },
        });
        expect(chat).toMatchObject({ id: 'i-1', type: 'chat', text: '你好' });
        expect(chat.data?.['turnId']).toBe('t-1');

        const tool = botItemToAgentItem({
            id: 'tool-1',
            seq: 2,
            at: 101,
            turnId: 't-1',
            status: 'done',
            type: 'tool',
            data: { name: 'bash', state: 'ok', result: { stdout: 'x' } },
        });
        expect(tool.type).toBe('tool');
        expect(tool.data).toMatchObject({ name: 'bash', state: 'ok' });

        const error = botItemToAgentItem({
            id: 'e-1',
            seq: 3,
            at: 102,
            turnId: 't-1',
            status: 'failed',
            type: 'error',
            data: { message: '炸了' },
        });
        expect(error.text).toBe('炸了');
    });
});

describe('botAskToAgentAsk：diy2 AskRequest → AgentAskRequest', () => {
    it('id = askId；questions 保留通用字段', async () => {
        const ask = botAskToAgentAsk({
            askId: 'a1',
            at: 1,
            questions: [
                { id: 'q1', question: '选哪个？', kind: 'choice', options: [{ value: 'x', label: 'X' }] },
            ],
        });
        expect(ask.id).toBe('a1');
        expect(ask.questions[0]).toMatchObject({ id: 'q1', question: '选哪个？', kind: 'choice' });
    });
});

describe('createBotRuntimeAgentAdapter', () => {
    const runToCompletion = (
        adapter: ReturnType<typeof createBotRuntimeAgentAdapter>,
        harness: ReturnType<typeof makeChat>,
        signal: AbortSignal,
    ): Promise<AgentEvent[]> =>
        new Promise<AgentEvent[]>((resolve, reject) => {
            const events: AgentEvent[] = [];
            adapter
                .run({
                    runId: 'run-1',
                    threadId: harness.spec.id,
                    command: { type: 'user.message', text: '在吗' },
                    history: [],
                    signal,
                })
                .subscribe({
                    next: (event) => events.push(event),
                    error: (error) => reject(error),
                    complete: () => resolve(events),
                });
        });

    it('user.message → runtime.say 跑一轮 → item 事件（跳过人类 user 条目，回复在）→ complete', async () => {
        const harness = await makeChat({ reply: () => '你好呀' });
        const adapter = createBotRuntimeAgentAdapter({
            runtime: harness.chat,
            subscribe: harness.subscribe,
            botId: BOT_A.id,
        });
        const events = await runToCompletion(adapter, harness, new AbortController().signal);
        const items = events
            .filter((event): event is Extract<AgentEvent, { type: 'item' }> => event.type === 'item')
            .map((event) => event.item as AgentItem);
        // 人类 chat 条目被过滤（runtime 自己会造 u-<runId> user item，避免重复）；回复保留
        expect(items.some((item) => (item.text ?? '').includes('在吗'))).toBe(false);
        expect(items.some((item) => (item.text ?? '').includes('你好呀'))).toBe(true);
    });

    it('createBotRuntimeAgentStore：load 读 BotRuntime.items() 映射；append 是 no-op', async () => {
        const harness = await makeChat({ reply: () => '库存测试' });
        const store = createBotRuntimeAgentStore({
            resolve: (threadId) => (threadId === harness.spec.id ? harness.chat : undefined),
        });
        await store.append(harness.spec.id, []); // no-op 不抛
        const adapter = createBotRuntimeAgentAdapter({
            runtime: harness.chat,
            subscribe: harness.subscribe,
            botId: BOT_A.id,
        });
        await runToCompletion(adapter, harness, new AbortController().signal);
        const snap = await store.load(harness.spec.id);
        expect(snap.threadId).toBe(harness.spec.id);
        expect(snap.items.some((item) => (item.text ?? '').includes('库存测试'))).toBe(true);
        const missing = await store.load('nope');
        expect(missing.items).toEqual([]);
    });

    it('abort → runtime.cancel：挂着的这一轮被取消，run 也能收尾', async () => {
        const harness = await makeChat({ hang: true });
        const adapter = createBotRuntimeAgentAdapter({
            runtime: harness.chat,
            subscribe: harness.subscribe,
            botId: BOT_A.id,
        });
        const ac = new AbortController();
        const done = runToCompletion(adapter, harness, ac.signal);
        await waitFor(async () => harness.runs.length > 0);
        ac.abort();
        const events = await Promise.race([
            done,
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('abort 后没有收尾')), 5000)),
        ]);
        // 中止之后这一轮不再产出内容（可能只有前面的 item）
        expect(Array.isArray(events)).toBe(true);
    });
});
