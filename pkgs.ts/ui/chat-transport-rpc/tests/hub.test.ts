// hub.test.ts —— StreamHub 的「流停住了没人知道」三条命门（2026-12-30）：
//   ① 建流失败（瞬时错误）要退避重试，不能把监听者静默丢下；
//   ② 静默卡死检测：服务端 keepalive 作存活信号；超时没帧就 abort + 重开（新流 ready）；
//      keepalive 不进业务监听者；
//   ③ ack 还在路上就退订：建流作废，下次订阅重新建流拿到 fresh ready（不泄漏旧流）。
//
// 用内存里的 WsLike 对端 + 真的 ChannelServerBinding 模拟服务端，走完整的 rpc 信封协议。

import { ChannelServerBinding, RpcSchema } from '@diy-agent/rpc';
import { WsTransport } from '@diy-agent/rpc/ws';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { StreamHub, topicOfChat } from '../src/hub';

// 服务端行为由每个用例切（handler 的实现读它）
interface ChatFrameSource {
    chat: (chat: string, attempt: number) => AsyncGenerator<unknown, void, unknown>;
}
let script: ChatFrameSource;
let attempts = 0;
/** 服务端 → 客户端每条帧的延迟（模拟「ack 还在路上」） */
let serverDelayMs = 0;

type Listener = (...args: unknown[]) => void;
interface FakeSocket {
    send(data: string | Uint8Array): void;
    close(): void;
    on(event: string, cb: Listener): void;
}

function makePair(): [FakeSocket, FakeSocket] {
    const messageHandlers = [new Set<Listener>(), new Set<Listener>()];
    const closeHandlers = [new Set<Listener>(), new Set<Listener>()];
    let closed = false;
    const make = (me: 0 | 1): FakeSocket => ({
        send(data: string | Uint8Array): void {
            if (closed) throw new Error('socket closed');
            const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
            const deliver = (): void => {
                for (const cb of messageHandlers[me === 0 ? 1 : 0]) cb({ toString: () => text }, false);
            };
            // 异步投递，和真 socket 一样不在 send 的同一个栈里 dispatch
            if (me === 1 && serverDelayMs > 0) setTimeout(deliver, serverDelayMs);
            else queueMicrotask(deliver);
        },
        close(): void {
            if (closed) return;
            closed = true;
            for (const cb of closeHandlers[0]) cb();
            for (const cb of closeHandlers[1]) cb();
        },
        on(event: string, cb: Listener): void {
            if (event === 'message') messageHandlers[me].add(cb);
            else if (event === 'close') closeHandlers[me].add(cb);
        },
    });
    return [make(0), make(1)];
}

const eventsApi = {
    chat: RpcSchema.serverStream({ input: { chat: z.string() }, output: z.unknown() }),
};

function attachServer(server: FakeSocket): void {
    const binding = new ChannelServerBinding(new WsTransport(server as never));
    binding._on('chat', eventsApi.chat, async function* ({ input }) {
        const attempt = ++attempts;
        yield* script.chat(input.chat, attempt);
    });
}

/** 内存 socket 对端（测试注入用；不用 vi.mock，见 scripts/check-no-vi-mock.sh） */
async function connectInMemory() {
    const [client, server] = makePair();
    attachServer(server);
    return client;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const started = Date.now();
    while (!check()) {
        if (Date.now() - started > timeoutMs) throw new Error('waitFor 超时');
        await wait(5);
    }
}

function hubOf(overrides: Partial<ConstructorParameters<typeof StreamHub>[0]> = {}): StreamHub {
    return new StreamHub({
        rpcUrl: 'ws://test/rpc',
        timeoutMs: 1_000,
        reconnect: { baseMs: 5, maxMs: 20 },
        connect: connectInMemory,
        ...overrides,
    });
}

beforeEach(() => {
    attempts = 0;
    serverDelayMs = 0;
});

describe('StreamHub 的静默卡死检测与重试', () => {
    it('wake()：流超过阈值没帧时立刻重开（睡眠/后台回来后不等看门狗）；新鲜的流不动', async () => {
        script = {
            chat: (_chat, attempt) => {
                if (attempt === 1) {
                    return (async function* () {
                        yield { kind: 'ready', keepaliveMs: 10 };
                        await new Promise<void>(() => undefined);
                        yield undefined;
                    })();
                }
                return (async function* () {
                    yield { kind: 'ready', keepaliveMs: 10 };
                    yield { kind: 'running', botIds: ['b1'] };
                    await new Promise<void>(() => undefined);
                })();
            },
        };
        // 看门狗间隔拉很大：只有 wake() 能触发重开（阈值 = min(idleTimeoutMs, 15s) = 40ms）
        const hub = hubOf({ idleTimeoutMs: 40, watchdogIntervalMs: 600_000 });
        const seen: unknown[] = [];
        hub.subscribe(topicOfChat('c-wake'), (event) => seen.push(event));
        await waitFor(() => seen.length >= 1);
        // 刚收到帧（不 stale）→ wake 不该重开
        hub.wake();
        await wait(20);
        expect(attempts).toBe(1);
        // 超过阈值没帧（模拟睡眠后醒来）→ wake 立刻重开，新流 ready → 上层重拉快照
        await wait(60);
        hub.wake();
        await waitFor(() => seen.length >= 3, 1500);
        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(seen).toContainEqual({ kind: 'running', botIds: ['b1'] });
        hub.close();
    });

    it('超时没有任何帧的流会被判死并重开（新流送 ready）', async () => {
        script = {
            chat: (_chat, attempt) => {
                if (attempt === 1) {
                    return (async function* () {
                        yield { kind: 'ready', keepaliveMs: 10 };
                        await new Promise<void>(() => undefined);
                        yield undefined;
                    })();
                }
                return (async function* () {
                    yield { kind: 'ready', keepaliveMs: 10 };
                    yield { kind: 'running', botIds: ['b1'] };
                    await new Promise<void>(() => undefined);
                    yield undefined;
                })();
            },
        };
        const hub = hubOf({ idleTimeoutMs: 40, watchdogIntervalMs: 10 });
        const seen: unknown[] = [];
        hub.subscribe(topicOfChat('c-stall'), (event) => seen.push(event));
        await waitFor(() => seen.length >= 3, 1500);
        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(seen[0]).toEqual({ kind: 'ready', keepaliveMs: 10 });
        expect(seen.filter((event) => (event as { kind?: string }).kind === 'ready').length).toBeGreaterThanOrEqual(
            2,
        );
        expect(seen).toContainEqual({ kind: 'running', botIds: ['b1'] });
        hub.close();
    });

    it('老服务端 ready 没声明 keepaliveMs：不启静默看门狗，空闲流不被误杀（部署偏斜不炸）', async () => {
        // 2026-12-30 现场：build prod 先换静态资产、服务进程还没重启（老服务端不发 keepalive），
        // 新客户端 30s 静默看门狗把每条流当卡死，每 ~35s 全部 abort + 重开（事件丢、RPC 风暴）。
        script = {
            chat: () =>
                (async function* () {
                    yield { kind: 'ready' };
                    await new Promise<void>(() => undefined);
                    yield undefined;
                })(),
        };
        const hub = hubOf({ idleTimeoutMs: 30, watchdogIntervalMs: 10 });
        const seen: unknown[] = [];
        hub.subscribe(topicOfChat('c-old-server'), (event) => seen.push(event));
        await waitFor(() => seen.length > 0);
        await wait(150);
        expect(attempts).toBe(1);
        expect(seen).toEqual([{ kind: 'ready' }]);
        hub.close();
    });

    it('ready 声明 keepaliveMs 后按「至少 3 个周期」算静默阈值（不按 30s 误杀慢心跳）', async () => {
        script = {
            chat: () =>
                (async function* () {
                    // 声明 20ms 心跳（阈值 = max(30, 60) = 60ms），但实际每 25ms 才发一次：不应被杀
                    yield { kind: 'ready', keepaliveMs: 20 };
                    for (let i = 0; i < 8; i += 1) {
                        await wait(25);
                        yield { kind: 'keepalive' };
                    }
                })(),
        };
        const hub = hubOf({ idleTimeoutMs: 30, watchdogIntervalMs: 10 });
        const seen: unknown[] = [];
        hub.subscribe(topicOfChat('c-slow-ka'), (event) => seen.push(event));
        await waitFor(() => seen.length > 0);
        await wait(180);
        expect(attempts).toBe(1);
        expect(seen).toEqual([{ kind: 'ready', keepaliveMs: 20 }]);
        hub.close();
    });

    it('心跳保活期间不会被判死', async () => {
        script = {
            chat: () =>
                (async function* () {
                    yield { kind: 'ready', keepaliveMs: 10 };
                    for (let i = 0; i < 100; i += 1) {
                        await wait(10);
                        yield { kind: 'keepalive' };
                    }
                })(),
        };
        const hub = hubOf({ idleTimeoutMs: 45, watchdogIntervalMs: 10 });
        const seen: unknown[] = [];
        hub.subscribe(topicOfChat('c-keepalive'), (event) => seen.push(event));
        await waitFor(() => seen.length > 0);
        await wait(100);
        expect(attempts).toBe(1);
        expect(seen).toEqual([{ kind: 'ready', keepaliveMs: 10 }]);
        hub.close();
    });

    it('建流失败（瞬时错误）会退避重试，直到成功并把 ready 送出来', async () => {
        script = {
            chat: (_chat, attempt) => {
                if (attempt === 1) {
                    return (async function* () {
                        yield* [];
                        throw new Error('临时故障');
                    })();
                }
                return (async function* () {
                    yield { kind: 'ready' };
                    yield { kind: 'running', botIds: ['b1'] };
                    await new Promise<void>(() => undefined);
                })();
            },
        };
        const hub = hubOf();
        const seen: unknown[] = [];
        hub.subscribe(topicOfChat('c2'), (event) => seen.push(event));
        await waitFor(() => seen.length >= 2, 1500);
        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(seen[0]).toEqual({ kind: 'ready' });
        expect(seen[1]).toEqual({ kind: 'running', botIds: ['b1'] });
        hub.close();
    });

    it('ack 还在路上就退订：旧建流作废，重新订阅拿到新流的 ready', async () => {
        serverDelayMs = 40;
        script = {
            chat: (_chat, attempt) => {
                if (attempt === 1) {
                    // 旧流（已退订的那笔）：就算真建起来也别发东西 —— 如果被错误复用就永远等不到 ready
                    return (async function* () {
                        yield { kind: 'ready' };
                        await new Promise<void>(() => undefined);
                    })();
                }
                return (async function* () {
                    yield { kind: 'ready' };
                    yield { kind: 'running', botIds: ['b1'] };
                    await new Promise<void>(() => undefined);
                })();
            },
        };
        const hub = hubOf();
        const first: unknown[] = [];
        const unsub = hub.subscribe(topicOfChat('c3'), (event) => first.push(event));
        // 等服务端真的收到第一笔建流（ack 还在 40ms 延迟的路上），这时退订
        await waitFor(() => attempts >= 1, 1500);
        unsub();
        await wait(60);
        const second: unknown[] = [];
        hub.subscribe(topicOfChat('c3'), (event) => second.push(event));
        await waitFor(() => second.length >= 2, 1500);
        expect(attempts).toBe(2);
        expect(second[0]).toEqual({ kind: 'ready' });
        expect(second[1]).toEqual({ kind: 'running', botIds: ['b1'] });
        expect(first).toEqual([]);
        hub.close();
    });
});
