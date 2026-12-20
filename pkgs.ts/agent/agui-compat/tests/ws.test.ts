// ws.test.ts —— AG-UI over WS（diy-rpc 的 WS / envelope 通道上的自定义传输绑定）。
//
// 钉的判据（spec/1.0 basic/transports 的绑定契约，逐条落在 diy-rpc 的帧上）：
//   ① `agui.run` serverStream：input.run = RunAgentInput → data 帧的 value 是一条 AG-UI 事件对象；
//      首条 RUN_STARTED、末条 RUN_FINISHED；end 帧干净收尾 = 终态（不是截断）；
//   ② 入站坏输入：RUN_STARTED 之前就被拒（error 帧 code=INVALID_ARGUMENT，没有任何 data 帧）；
//   ③ 命令通道 forwardedProps.command：命令流也是「一条流 = 一条 run」（RUN_STARTED → CUSTOM … → RUN_FINISHED）；
//   ④ 取消：diy-rpc 的 cancel 帧 = 截断（退订、不伪造 RUN_FINISHED）；run.cancel 命令 = 流内 outcome cancelled；
//   ⑤ 真 WS 往返（ws WebSocketServer + WsTransport + ChannelServerBinding）照同一套契约跑通；
//   ⑥ agui.snapshot unary（diy 扩展）。

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';

import { ChannelClientBinding, ChannelServerBinding, createMemTransportPair } from '@diy-agent/rpc';
import { WsTransport } from '@diy-agent/rpc/ws';
import type { AgentEvent } from '@diy-agent/agent-protocol';
import { createAgentRuntime, type AgentAdapter } from '@diy-agent/agent-runtime';

import { bindAguiWs, type AguiEvent } from '../src/index';

const THREAD = 'default/agui-ws';
const NOW = 1_700_000_000_000;

/** 假 adapter：订阅后异步发事件（与 handler.test.ts 同款；失败 / 取消都能触发） */
function scriptedAdapter(
    events: Array<Omit<AgentEvent, 'runId'> | ((runId: string) => AgentEvent)>,
    opts?: { delayMs?: number; fail?: string },
): AgentAdapter & { aborted: boolean[] } {
    const aborted: boolean[] = [];
    return {
        id: 'demo',
        author: { id: 'demo', name: '演示助手', role: 'bot' },
        aborted,
        run(input) {
            return {
                subscribe(observer) {
                    const index = aborted.length;
                    aborted.push(false);
                    input.signal.addEventListener('abort', () => {
                        aborted[index] = true;
                    });
                    setTimeout(() => {
                        if (input.signal.aborted) {
                            observer.complete?.();
                            return;
                        }
                        if (opts?.fail !== undefined) {
                            observer.error?.(new Error(opts.fail));
                            return;
                        }
                        for (const item of events) {
                            const event =
                                typeof item === 'function' ? item(input.runId) : { ...item, runId: input.runId };
                            observer.next?.(event as AgentEvent);
                        }
                        observer.complete?.();
                    }, opts?.delayMs ?? 0);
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

interface Harness {
    runtime: ReturnType<typeof createAgentRuntime>;
    client: ChannelClientBinding;
    dispose: () => void;
}

/** 内存通道（无真实 socket）：ChannelServerBinding + bindAguiWs + ChannelClientBinding */
function memHarness(adapter: AgentAdapter): Harness {
    const { serverTx, clientTx } = createMemTransportPair();
    const server = new ChannelServerBinding(serverTx);
    const runtime = createAgentRuntime({ agents: { default: adapter } });
    bindAguiWs(server, { runtime, now: () => NOW });
    return {
        runtime,
        client: new ChannelClientBinding(clientTx),
        dispose: () => {
            server.destroy();
            // ChannelClientBinding 没有 destroy 别名；dispose 是同一件事
            (server as unknown as { destroy(): void }).destroy();
        },
    };
}

function runInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        threadId: THREAD,
        runId: 'run-1',
        messages: [{ id: 'm1', role: 'user', content: '在吗' }],
        ...overrides,
    };
}

async function collect(handle: AsyncIterable<unknown>): Promise<AguiEvent[]> {
    const out: AguiEvent[] = [];
    for await (const value of handle) out.push(value as AguiEvent);
    return out;
}

describe('bindAguiWs（diy-rpc 的 WS 绑定）', () => {
    it('agui.run：data 帧 value = AG-UI 事件对象；首条 RUN_STARTED、末条 RUN_FINISHED；end 帧干净收尾', async () => {
        const h = memHarness(scriptedAdapter([{ type: 'text.delta', delta: '你好' }]));
        const handle = await h.client.serverStream('agui.run', { input: { run: runInput() }, meta: {} });
        const events = await collect(handle);
        expect(events.map((event) => event.type)).toEqual([
            'RUN_STARTED',
            'CUSTOM',
            'TEXT_MESSAGE_START',
            'TEXT_MESSAGE_CONTENT',
            'TEXT_MESSAGE_END',
            'CUSTOM',
            'RUN_FINISHED',
        ]);
        expect(events[0]).toMatchObject({ type: 'RUN_STARTED', threadId: THREAD, runId: 'run-1', timestamp: NOW });
        expect(events[1]).toMatchObject({ type: 'CUSTOM', name: 'diy.item', value: { type: 'chat', text: '在吗' } });
        expect(events.at(-1)).toMatchObject({
            type: 'RUN_FINISHED',
            threadId: THREAD,
            runId: 'run-1',
            outcome: { type: 'success' },
        });
        h.dispose();
    });

    it('坏输入在 RUN_STARTED 之前被拒：error 帧 code=INVALID_ARGUMENT，没有 data 帧', async () => {
        const h = memHarness(scriptedAdapter([]));
        const cases: Array<Record<string, unknown>> = [
            runInput({ threadId: '' }),
            runInput({ messages: [{ id: 'm1', role: 'assistant', content: 'hi' }] }),
            runInput({ runId: undefined }),
            runInput({ messages: 'nope' }),
        ];
        for (const run of cases) {
            const delivered: unknown[] = [];
            let code: string | undefined;
            try {
                const handle = await h.client.serverStream('agui.run', { input: { run }, meta: {} });
                for await (const value of handle) delivered.push(value);
            } catch (error) {
                code = (error as { code?: string }).code;
            }
            expect(delivered).toEqual([]);
            expect(code).toBe('INVALID_ARGUMENT');
        }
        h.dispose();
    });

    it('命令通道 forwardedProps.command：命令流也开 RUN_STARTED、收 RUN_FINISHED（reason=command）', async () => {
        const h = memHarness(scriptedAdapter([]));
        const modelRun = await h.client.serverStream('agui.run', {
            input: {
                run: {
                    threadId: THREAD,
                    runId: 'cmd-1',
                    messages: [],
                    forwardedProps: { modelKey: 'm2' },
                },
            },
            meta: {},
        });
        const modelEvents = await collect(modelRun);
        expect(modelEvents.map((event) => event.type)).toEqual(['RUN_STARTED', 'CUSTOM', 'RUN_FINISHED']);
        expect(modelEvents[1]).toMatchObject({ type: 'CUSTOM', name: 'diy.model.changed' });
        expect(modelEvents.at(-1)).toMatchObject({
            type: 'RUN_FINISHED',
            runId: 'cmd-1',
            outcome: { type: 'success' },
            metadata: { diy: { reason: 'command' } },
        });

        // run.cancel 命令：没有正在跑的轮 → notice + RUN_FINISHED（不是 RUN_ERROR）
        const cancelRun = await h.client.serverStream('agui.run', {
            input: { run: { threadId: THREAD, runId: 'cmd-2', messages: [], forwardedProps: { command: { type: 'run.cancel' } } } },
            meta: {},
        });
        const cancelEvents = await collect(cancelRun);
        expect(cancelEvents.map((event) => (event.type === 'CUSTOM' ? event.name : event.type))).toEqual([
            'RUN_STARTED',
            'diy.notice',
            'RUN_FINISHED',
        ]);
        h.dispose();
    });

    it('取消：diy-rpc 的 cancel 帧 → 退订（截断，不伪造 RUN_FINISHED）；run.cancel 命令 → 流内 outcome cancelled', async () => {
        const adapter = scriptedAdapter([{ type: 'text.delta', delta: '慢' }], { delayMs: 200 });
        const h = memHarness(adapter);

        // ① 传输层取消（abort → cancel 帧）
        const ac = new AbortController();
        const handle = await h.client.serverStream(
            'agui.run',
            { input: { run: runInput({ runId: 'run-slow' }) }, meta: {} },
            { signal: ac.signal },
        );
        const seen: AguiEvent[] = [];
        let cancelCode: string | undefined;
        try {
            for await (const value of handle) {
                seen.push(value as AguiEvent);
                ac.abort();
            }
        } catch (error) {
            cancelCode = (error as { code?: string }).code;
        }
        expect(cancelCode).toBe('CANCELLED');
        expect(seen.some((event) => event.type === 'RUN_FINISHED')).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(adapter.aborted.some(Boolean)).toBe(true);

        // ② run.cancel 命令（正常取消一轮）：慢轮那边收到 RUN_FINISHED(cancelled)
        const h2 = memHarness(scriptedAdapter([{ type: 'text.delta', delta: '慢' }], { delayMs: 200 }));
        const runHandle = await h2.client.serverStream('agui.run', {
            input: { run: runInput({ runId: 'run-cancel' }) },
            meta: {},
        });
        const runEvents: AguiEvent[] = [];
        const pump = (async () => {
            for await (const value of runHandle) runEvents.push(value as AguiEvent);
        })();
        await new Promise((resolve) => setTimeout(resolve, 30));
        const cancelHandle = await h2.client.serverStream('agui.run', {
            input: { run: { threadId: THREAD, runId: 'cmd-cancel', messages: [], forwardedProps: { command: { type: 'run.cancel' } } } },
            meta: {},
        });
        await collect(cancelHandle);
        await pump;
        expect(runEvents.at(-1)).toMatchObject({
            type: 'RUN_FINISHED',
            runId: 'run-cancel',
            outcome: { type: 'cancelled' },
        });
        h.dispose();
        h2.dispose();
    });

    it('前置命令的事件不丢：state.patch 成了、user.message 被拒 → STATE_SNAPSHOT 在 RUN_ERROR 之前（不回退到「先 STARTED 就丢缓冲」）', async () => {
        const slow = scriptedAdapter([{ type: 'text.delta', delta: '慢' }], { delayMs: 250 });
        const h = memHarness(slow);
        // ① 先起一轮慢轮占住线程
        const ac = new AbortController();
        const slowHandle = await h.client.serverStream(
            'agui.run',
            { input: { run: runInput({ runId: 'run-slow' }) }, meta: {} },
            { signal: ac.signal },
        );
        const iteration = (async () => {
            try {
                for await (const _ of slowHandle) {
                    // 只看它开着
                }
            } catch {
                // 收尾时局部取消（CANCELLED）——正常
            }
        })();
        await new Promise((resolve) => setTimeout(resolve, 60));

        // ② 同线程第二条 run 带 state：state.patch 成功，user.message 撞「已有正在跑的轮」→ RUN_ERROR
        const second = await h.client.serverStream('agui.run', {
            input: {
                run: runInput({ runId: 'run-second', messages: [{ id: 'm2', role: 'user', content: '再来一条' }], state: { k: 1 } }),
            },
            meta: {},
        });
        const events = await collect(second);
        expect(events.map((event) => event.type)).toEqual(['RUN_STARTED', 'STATE_SNAPSHOT', 'RUN_ERROR']);
        expect(events[1]).toMatchObject({ type: 'STATE_SNAPSHOT', snapshot: { k: 1 } });
        expect(events[2]).toMatchObject({ type: 'RUN_ERROR' });

        // 收尾：先取消慢流（否则客户端那条流还挂着），再 destroy
        ac.abort();
        await iteration;
        h.dispose();
    });

    it('agui.snapshot unary：返回线程快照（items / running）', async () => {
        const h = memHarness(scriptedAdapter([{ type: 'text.delta', delta: '你好' }]));
        // 先跑一轮，快照里应有 user + bot 两条 chat
        const handle = await h.client.serverStream('agui.run', { input: { run: runInput() }, meta: {} });
        await collect(handle);
        const snap = (await h.client.invoke('agui.snapshot', {
            input: { threadId: THREAD },
            meta: {},
        })) as { threadId: string; items: Array<{ type: string; text?: string }>; running?: boolean };
        expect(snap.threadId).toBe(THREAD);
        expect(snap.items.filter((item) => item.type === 'chat').map((item) => item.text)).toEqual(['在吗', '你好']);
        expect(snap.running).toBe(false);
        h.dispose();
    });

    it('agui.capabilities：unary 返回能力声明（protocolVersion 1.0 / 4 方法 / commands / custom 表 / 未支持项）', async () => {
        const h = memHarness(scriptedAdapter([]));
        const caps = (await h.client.invoke('agui.capabilities', { input: {}, meta: {} })) as {
            protocolVersion: string;
            methods: Array<{ name: string }>;
            commands: string[];
            events: { custom: string[] };
            unsupported: string[];
        };
        expect(caps.protocolVersion).toBe('1.0');
        expect(caps.methods.map((method) => method.name)).toEqual(['run', 'snapshot', 'replay', 'capabilities']);
        expect(caps.commands).toContain('run.cancel');
        expect(caps.events.custom).toContain('diy.item');
        expect(caps.unsupported).toContain('resume');
        h.dispose();
    });

    it('seq + 重放 + aguiSeq：每条事件带 metadata.diy.seq（跨 run 连续）；agui.replay 从 fromSeq 续；agui.snapshot 带 aguiSeq', async () => {
        const h = memHarness(scriptedAdapter([{ type: 'text.delta', delta: '你好' }]));
        const run1 = await h.client.serverStream('agui.run', { input: { run: runInput() }, meta: {} });
        const ev1 = await collect(run1);
        const seqs1 = ev1.map((event) => (event as { metadata?: { diy?: { seq?: number } } }).metadata?.diy?.seq);
        expect(seqs1).toEqual(seqs1.map((_, index) => index + 1)); // 1..n 单调

        const snap = (await h.client.invoke('agui.snapshot', {
            input: { threadId: THREAD },
            meta: {},
        })) as { aguiSeq?: number };
        expect(snap.aguiSeq).toBe(ev1.length);

        // 从 fromSeq=2 重放：拿到 seq 3..n（= 原流后缀）
        const replay = await h.client.serverStream('agui.replay', {
            input: { threadId: THREAD, fromSeq: 2 },
            meta: {},
        });
        const replayed = await collect(replay);
        expect(replayed.map((event) => (event as { metadata?: { diy?: { seq?: number } } }).metadata?.diy?.seq)).toEqual(
            seqs1.slice(2),
        );
        // fromSeq 缺省 = 账本里全部
        const all = await collect(
            await h.client.serverStream('agui.replay', { input: { threadId: THREAD }, meta: {} }),
        );
        expect(all).toHaveLength(ev1.length);

        // 同线程第二条 run 接着编号（按线程单调，不重置）
        const run2 = await h.client.serverStream('agui.run', { input: { run: runInput({ runId: 'run-2' }) }, meta: {} });
        const ev2 = await collect(run2);
        expect((ev2[0] as { metadata?: { diy?: { seq?: number } } }).metadata?.diy?.seq).toBe(ev1.length + 1);
        h.dispose();
    });
});

describe('真实 WebSocket 往返（ws + WsTransport + ChannelServerBinding）', () => {
    let wss: WebSocketServer | undefined;

    afterEach(async () => {
        await new Promise<void>((resolve) => {
            if (wss === undefined) {
                resolve();
                return;
            }
            for (const client of wss.clients) client.terminate();
            wss.close(() => resolve());
            wss = undefined;
        });
    });

    it('同一套帧契约走真 WS：run → 事件序列 + snapshot', async () => {
        const runtime = createAgentRuntime({ agents: { default: scriptedAdapter([{ type: 'text.delta', delta: '哇' }]) } });
        wss = new WebSocketServer({ port: 0 });
        await new Promise<void>((resolve) => wss!.once('listening', () => resolve()));
        const address = wss.address() as { port: number };
        wss.on('connection', (socket) => {
            const binding = new ChannelServerBinding(new WsTransport(socket));
            bindAguiWs(binding, { runtime, now: () => NOW });
        });

        const socket = new WebSocket(`ws://127.0.0.1:${String(address.port)}/agui-ws`);
        await new Promise<void>((resolve, reject) => {
            socket.once('open', () => resolve());
            socket.once('error', () => reject(new Error('ws 建连失败')));
        });
        const client = new ChannelClientBinding(new WsTransport(socket));
        const handle = await client.serverStream('agui.run', { input: { run: runInput() }, meta: {} });
        const events = await collect(handle);
        expect(events.map((event) => event.type)).toEqual([
            'RUN_STARTED',
            'CUSTOM',
            'TEXT_MESSAGE_START',
            'TEXT_MESSAGE_CONTENT',
            'TEXT_MESSAGE_END',
            'CUSTOM',
            'RUN_FINISHED',
        ]);
        const snap = (await client.invoke('agui.snapshot', { input: { threadId: THREAD }, meta: {} })) as {
            items: Array<{ text?: string }>;
        };
        expect(snap.items.some((item) => item.text === '哇')).toBe(true);
        client.dispose();
    });
});
