// runtime.test.ts —— agent-runtime 的装配面：runtime + memory store + handler（HTTP + NDJSON）。
//
// 这里钉的是「别的 app 也能用」的判据（不经过 diy2）：
//   ① adapter 只要返回 Observable（cold，订阅才开跑）就能接进 runtime；
//   ② 一轮 user.message 落两条时间线条目（user / assistant）+ run.started/finished；
//   ③ handler 是 WHATWG Request/Response：GET snapshot、POST command → NDJSON 流；
//   ④ 取消（unsubscribe）会传到 adapter 的 AbortSignal。

import { describe, expect, it } from 'vitest';

import { decodeNdjson, type AgentCommand, type AgentEvent } from '@diy-agent/agent-protocol';

import { createAgentRuntime, createAgentRuntimeHandler, createMemoryStore, type AgentAdapter } from '@diy-agent/agent-runtime';

/** 一个最小 adapter：订阅时回一句固定文本（可延迟/可取消） */
function textAdapter(reply: string): AgentAdapter & { aborted: boolean[] } {
    const aborted: boolean[] = [];
    return {
        id: 'demo',
        author: { id: 'demo', name: '演示助手', role: 'bot' },
        aborted,
        run(input) {
            return {
                subscribe(observer) {
                    aborted.push(false);
                    const index = aborted.length - 1;
                    input.signal.addEventListener('abort', () => {
                        aborted[index] = true;
                    });
                    setTimeout(() => {
                        if (input.signal.aborted) {
                            observer.complete?.();
                            return;
                        }
                        observer.next?.({ type: 'text.delta', runId: input.runId, delta: reply });
                        observer.complete?.();
                    }, 20);
                    return {
                        unsubscribe() {
                            aborted[index] = true;
                        },
                    };
                },
            };
        },
    };
}

function collect(events$: ReturnType<ReturnType<typeof createAgentRuntime>['command']>): Promise<AgentEvent[]> {
    return new Promise((resolve, reject) => {
        const events: AgentEvent[] = [];
        events$.subscribe({
            next: (event) => events.push(event),
            error: (error: unknown) => reject(error instanceof Error ? error : new Error(String(error))),
            complete: () => resolve(events),
        });
    });
}

describe('createAgentRuntime + createMemoryStore', () => {
    it('user.message → user 条目 / run.started / 内容事件 / assistant 条目 / run.finished', async () => {
        const runtime = createAgentRuntime({ agents: { default: textAdapter('你好，我是演示助手') } });
        const events = await collect(
            runtime.command({ threadId: 't1', command: { type: 'user.message', text: '在吗' } }),
        );

        expect(events.map((event) => event.type)).toEqual([
            'item',
            'run.started',
            'text.delta',
            'item',
            'run.finished',
        ]);
        const first = events[0]!;
        expect(first.type === 'item' && first.item.text).toBe('在吗');
        expect(first.type === 'item' && first.item.author?.role).toBe('human');

        const snapshot = await runtime.snapshot('t1');
        expect(snapshot.items).toHaveLength(2);
        expect(snapshot.items[0]!.seq).toBe(1);
        expect(snapshot.items[1]!.seq).toBe(2);
        expect(snapshot.items[1]!.text).toBe('你好，我是演示助手');
        expect(snapshot.items[1]!.author?.name).toBe('演示助手');
        expect(snapshot.running).toBe(false);
    });

    it('adapter 失败：落一条 error 条目进 store + emit item + run.failed（刷新后失败不丢）', async () => {
        const failing: AgentAdapter = {
            id: 'demo',
            run() {
                return {
                    subscribe(observer) {
                        queueMicrotask(() => observer.error?.(new Error('模型挂了')));
                        return { unsubscribe() {} };
                    },
                };
            },
        };
        const runtime = createAgentRuntime({ agents: { default: failing } });
        const events = await collect(
            runtime.command({ threadId: 't1', command: { type: 'user.message', text: 'hi' } }),
        );
        const failed = events.find((event) => event.type === 'run.failed');
        expect(failed?.type === 'run.failed' && failed.message).toContain('模型挂了');
        const errorItem = events.find((event) => event.type === 'item' && event.item.type === 'error');
        expect(errorItem?.type === 'item' && errorItem.item.text).toBe('模型挂了');
        const snapshot = await runtime.snapshot('t1');
        expect(snapshot.items.some((item) => item.type === 'error' && item.text === '模型挂了')).toBe(true);
        expect(snapshot.running).toBe(false);
    });

    it('state.patch 写进 store 并回 state 事件；snapshot 读得到', async () => {
        const runtime = createAgentRuntime({ agents: { default: textAdapter('ok') } });
        const events = await collect(
            runtime.command({ threadId: 't1', command: { type: 'state.patch', patch: { city: 'NYC' } } }),
        );
        expect(events).toEqual([{ type: 'state', state: { city: 'NYC' } }]);
        expect((await runtime.snapshot('t1')).state).toEqual({ city: 'NYC' });
    });

    it('unsubscribe = 取消：adapter 的 AbortSignal 收到 abort', async () => {
        const adapter = textAdapter('晚点回');
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        const subscription = runtime
            .command({ threadId: 't1', command: { type: 'user.message', text: '嗨' } })
            .subscribe({});
        // 等 runtime 把 adapter 订阅上（它先 await store.load / append）
        await new Promise((resolve) => setTimeout(resolve, 5));
        subscription.unsubscribe();
        expect(adapter.aborted[0]).toBe(true);
    });

    it('没有注册的 agent：流以 error 结束', async () => {
        const runtime = createAgentRuntime({ agents: {} });
        await expect(
            collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: '在吗' } })),
        ).rejects.toThrow(/没有注册的 agent/);
    });

    it('adapter 发的 item 事件（step/tool 等）也落 store 并转发', async () => {
        const adapter: AgentAdapter = {
            id: 'a',
            run(input) {
                return {
                    subscribe(observer) {
                        queueMicrotask(() => {
                            observer.next?.({
                                type: 'item',
                                item: {
                                    id: 'step-r1-0',
                                    at: 1,
                                    type: 'step',
                                    status: 'done',
                                    data: { stepInfo: { step: 0 } },
                                },
                            });
                            observer.next?.({ type: 'text.delta', runId: input.runId, delta: 'ok' });
                            observer.complete?.();
                        });
                        return { unsubscribe() {} };
                    },
                };
            },
        };
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        const events = await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: 'hi' } }));
        expect(events.some((event) => event.type === 'item' && event.item.id === 'step-r1-0')).toBe(true);
        expect((await runtime.snapshot('t1')).items.map((item) => item.id)).toContain('step-r1-0');
    });

    it('reasoning.delta / tool.call+result 归约成 reasoning / tool 条目，收尾落 store（刷新后过程组不丢）', async () => {
        const adapter: AgentAdapter = {
            id: 'a',
            author: { id: 'demo-bot', name: '演示助手', role: 'bot' },
            run(input) {
                return {
                    subscribe(observer) {
                        queueMicrotask(() => {
                            observer.next?.({ type: 'reasoning.delta', runId: input.runId, delta: '想一' });
                            observer.next?.({ type: 'reasoning.delta', runId: input.runId, delta: '想' });
                            observer.next?.({
                                type: 'tool.call',
                                runId: input.runId,
                                callId: 'c1',
                                name: 'bash',
                                input: { command: 'pwd' },
                            });
                            observer.next?.({
                                type: 'tool.result',
                                runId: input.runId,
                                callId: 'c1',
                                output: '---\nok: true',
                            });
                            observer.next?.({ type: 'text.delta', runId: input.runId, delta: '好了' });
                            observer.complete?.();
                        });
                        return { unsubscribe() {} };
                    },
                };
            },
        };
        const runtime = createAgentRuntime({ agents: { default: adapter } });
        await collect(runtime.command({ threadId: 't1', command: { type: 'user.message', text: '跑 pwd' } }));
        const snapshot = await runtime.snapshot('t1');
        expect(snapshot.items.map((item) => item.type)).toEqual(['chat', 'reasoning', 'tool', 'chat']);
        const reasoning = snapshot.items[1]!;
        expect(reasoning.text).toBe('想一想');
        expect(reasoning.status).toBe('done');
        expect(reasoning.data?.chars).toBe(3);
        const tool = snapshot.items[2]!;
        expect(tool.status).toBe('done');
        expect(tool.data?.name).toBe('bash');
        expect(tool.data?.output).toBe('---\nok: true');
        expect(snapshot.items[3]!.text).toBe('好了');
    });

    it('createMemoryStore 单独用：append 补 seq，load 拿副本', async () => {
        const store = createMemoryStore();
        await store.append('t1', [{ id: 'a', at: 1, type: 'chat', text: 'x' }]);
        await store.append('t1', [{ id: 'b', at: 2, type: 'chat', text: 'y' }]);
        const snap = await store.load('t1');
        expect(snap.seq).toBe(2);
        expect(snap.items.map((item) => item.seq)).toEqual([1, 2]);
        snap.items.push({ id: 'c', at: 3, type: 'chat' });
        expect((await store.load('t1')).items).toHaveLength(2);
    });
});

describe('createAgentRuntimeHandler：WHATWG Request/Response', () => {
    function makeHandler(): (req: Request) => Promise<Response> {
        const runtime = createAgentRuntime({ agents: { default: textAdapter('收到') } });
        return createAgentRuntimeHandler({ runtime });
    }

    it('POST /api/agent/command → NDJSON 流（每行一个 AgentEvent）', async () => {
        const handler = makeHandler();
        const response = await handler(
            new Request('http://localhost/api/agent/command', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ threadId: 't1', command: { type: 'user.message', text: '你好' } }),
            }),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('application/x-ndjson');
        const text = await response.text();
        const events = text
            .split('\n')
            .map(decodeNdjson)
            .filter((event): event is AgentEvent => event !== undefined);
        expect(events.map((event) => event.type)).toContain('text.delta');
        expect(events[events.length - 1]!.type).toBe('run.finished');

        // 同一 handler 的 GET snapshot 读得到刚落的条目
        const snap = await handler(new Request('http://localhost/api/agent/snapshot?threadId=t1'));
        expect(snap.status).toBe(200);
        const body = (await snap.json()) as { items: unknown[]; threadId: string };
        expect(body.threadId).toBe('t1');
        expect(body.items).toHaveLength(2);
    });

    it('缺 threadId → 400；未知路径 → 404', async () => {
        const handler = makeHandler();
        const bad = await handler(
            new Request('http://localhost/api/agent/command', {
                method: 'POST',
                body: JSON.stringify({ command: { type: 'user.message', text: 'x' } }),
            }),
        );
        expect(bad.status).toBe(400);
        const missing = await handler(new Request('http://localhost/api/agent/nope'));
        expect(missing.status).toBe(404);
        const outside = await handler(new Request('http://localhost/other'));
        expect(outside.status).toBe(404);
    });
});
