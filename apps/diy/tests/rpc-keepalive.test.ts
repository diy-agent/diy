// tests/rpc-keepalive.test.ts —— 弹道：服务端空闲流每 keepAliveMs 吐一条 keepalive 帧。
//
// 为什么必须：客户端 StreamHub 靠「多久没收到任何帧」判定静默卡死并重开（见
// pkgs.ts/ui/chat-transport-rpc/src/hub.ts）；没有服务端的保活帧，空闲流和卡死的流在客户端
// 看来一模一样。这里直接启一个真的 createRpcSocket 验这条帧真的会出来。

import { createServer, type Server } from 'node:http';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { createRpcSocket, KEEPALIVE_KIND, RPC_PATH } from '@diy-agent/diy-runtime';
import { describe, expect, it } from 'vitest';

describe('/rpc 流保活帧', () => {
    it('chat 流空闲时定期发 keepalive（ready 之后），关掉流后定时器清干净', async () => {
        const rpc = createRpcSocket({
            path: RPC_PATH,
            keepAliveMs: 30,
            attach: () => () => undefined,
            hasChat: () => true,
        });
        const server: Server = createServer((_req, res) => {
            res.statusCode = 404;
            res.end();
        });
        server.on('upgrade', (req, socket, head) => {
            rpc.handleUpgrade(req, socket, head);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('没有端口');

        const transport = new WsTransport(await connectWs(`ws://127.0.0.1:${address.port}${RPC_PATH}`, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        const controller = new AbortController();
        try {
            const handle = await binding.serverStream(
                'chat',
                { input: { chat: 'any' } },
                { signal: controller.signal },
            );
            const iterator = handle[Symbol.asyncIterator]();
            // ready 声明了后续保活间隔（客户端据此启用静默看门狗）
            expect((await iterator.next()).value).toEqual({ kind: 'ready', keepaliveMs: 30 });
            const keepalive = await Promise.race([
                iterator.next(),
                new Promise<never>((_, reject) => setTimeout(() => reject(new Error('等 keepalive 超时')), 1_500)),
            ]);
            expect(keepalive).toEqual({ value: { kind: KEEPALIVE_KIND }, done: false });
        } finally {
            controller.abort();
            transport.close();
            rpc.close();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it('单条流队列有上限：慢消费时丢过期 streaming item（留最新），不会无界增长', async () => {
        // attach 一次性灌 5000 条流式 item（队列上限 3000）：留最新的一批（n=2000..4999）
        const rpc = createRpcSocket({
            path: RPC_PATH,
            keepAliveMs: 0,
            attach: (_chat, sink) => {
                for (let i = 0; i < 5000; i += 1) {
                    sink({ kind: 'item', item: { id: 'm1', status: 'streaming', n: i } });
                }
                return () => undefined;
            },
            hasChat: () => true,
        });
        const server: Server = createServer((_req, res) => {
            res.statusCode = 404;
            res.end();
        });
        server.on('upgrade', (req, socket, head) => {
            rpc.handleUpgrade(req, socket, head);
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        if (address === null || typeof address === 'string') throw new Error('没有端口');

        const transport = new WsTransport(
            await connectWs(`ws://127.0.0.1:${address.port}${RPC_PATH}`, { timeoutMs: 2_000 }),
        );
        const binding = new ChannelClientBinding(transport);
        const controller = new AbortController();
        try {
            const handle = await binding.serverStream('chat', { input: { chat: 'any' } }, { signal: controller.signal });
            const iterator = handle[Symbol.asyncIterator]();
            expect((await iterator.next()).value).toEqual({ kind: 'ready' });
            let count = 0;
            let lastN = -1;
            for (;;) {
                const next = await Promise.race([
                    iterator.next(),
                    new Promise<null>((resolve) => setTimeout(() => resolve(null), 200)),
                ]);
                if (next === null || next.done === true) break;
                const value = next.value as { kind?: string; item?: { n?: number } };
                if (value.kind === 'item') {
                    count += 1;
                    lastN = value.item?.n ?? lastN;
                }
            }
            expect(count).toBeLessThanOrEqual(3000);
            expect(count).toBeGreaterThan(0);
            // 丢的是最早的 streaming item：最后收到的是最新那条
            expect(lastN).toBe(4999);
        } finally {
            controller.abort();
            transport.close();
            rpc.close();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});
