/**
 * ws-specific.test.ts — WebSocket transport 协议特有行为
 *
 * 四流模式已在 binding.test.ts 参数化覆盖（ws harness）。这里只测 ws 独有：单连接
 * 多路复用（并发 unary、unary+stream 同连）、两条独立连接的隔离，以及
 * 对端坏帧的关闭终态（R20 P1-A：JSON.parse 崩溃/悬挂回归）。
 */
import { describe, it, expect } from 'vitest';
import { WebSocketServer, WebSocket } from 'ws';
import { z } from 'zod';
import {
  RpcSchema,
  createTypedClient,
  ChannelClientBinding,
  ChannelServerBinding,
} from '../../src/index';
import { WsTransport } from '../../src/transport/ws';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const api = RpcSchema.group({
  children: {
    ping: RpcSchema.unary({ input: { msg: z.string() }, output: z.string() }),
    slow: RpcSchema.unary({
      input: { delay: z.number(), id: z.number() },
      output: z.object({ id: z.number() }),
    }),
    count: RpcSchema.serverStream({ input: { n: z.number() }, output: z.number() }),
  },
});

function connect(url: string): Promise<WebSocket> {
  const ws = new WebSocket(url);
  return new Promise((r) => ws.once('open', () => r(ws)));
}

describe('ws-transport 协议特有', () => {
  it('单连接多路复用：并发 unary、unary+stream、两连接隔离', async () => {
    // 独立端口段（20923+）：与 wsHarness（18923–19922）及坏帧用例（21923+）互不相交，避免平行 worker 撞端口
    const port = 20923 + Math.floor(Math.random() * 1000);
    const wss = new WebSocketServer({ port });
    await new Promise<void>((r) => wss.once('listening', () => r()));

    wss.on('connection', (ws) => {
      const server = new ChannelServerBinding(new WsTransport(ws));
      server._on('ping', api.ping, async ({ input }) => `pong: ${input.msg}`);
      server._on('slow', api.slow, async ({ input }) => {
        await sleep(input.delay);
        return { id: input.id };
      });
      server._on('count', api.count, async function* ({ input }) {
        for (let i = 0; i < input.n; i++) {
          await sleep(5);
          yield i;
        }
      });
    });

    try {
      // 1. 单连接：并发 unary 多路复用
      const ws = await connect(`ws://127.0.0.1:${port}`);
      const cli = createTypedClient(new ChannelClientBinding(new WsTransport(ws)), api);
      const results = await Promise.all([
        cli.slow({ delay: 30, id: 1 }),
        cli.slow({ delay: 10, id: 2 }),
        cli.slow({ delay: 20, id: 3 }),
      ]);
      expect(results.map((r) => r.id)).toEqual([1, 2, 3]);

      // 2. 单连接：unary + stream 同连并发
      const [pingResult, streamHandle] = await Promise.all([
        cli.ping({ msg: 'concurrent' }),
        cli.count({ n: 5 }),
      ]);
      expect(pingResult).toBe('pong: concurrent');
      const nums: number[] = [];
      for await (const v of streamHandle) nums.push(v);
      expect(nums).toEqual([0, 1, 2, 3, 4]);
      ws.close();

      // 3. 两条独立连接隔离
      const ws1 = await connect(`ws://127.0.0.1:${port}`);
      const ws2 = await connect(`ws://127.0.0.1:${port}`);
      const cli1 = createTypedClient(new ChannelClientBinding(new WsTransport(ws1)), api);
      const cli2 = createTypedClient(new ChannelClientBinding(new WsTransport(ws2)), api);
      const [r1, r2] = await Promise.all([
        cli1.ping({ msg: 'from 1' }),
        cli2.ping({ msg: 'from 2' }),
      ]);
      expect(r1).toBe('pong: from 1');
      expect(r2).toBe('pong: from 2');
      ws1.close();
      ws2.close();
    } finally {
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });

  it('对端坏帧：传输关闭终态 + pending 调用 DISPOSED 落定（R20 P1-A）', async () => {
    // 独立端口段（21923+）：避开 wsHarness/ws-specific 的 18923–19922 随机段，
    // 平行 worker 下撞端口会导致 EADDRINUSE → 另一侧 start() 挂起超时
    const port = 21923 + Math.floor(Math.random() * 1000);
    const wss = new WebSocketServer({ port });
    await new Promise<void>((r) => wss.once('listening', () => r()));
    try {
      const ws = await connect(`ws://127.0.0.1:${port}`);
      const client = new ChannelClientBinding(new WsTransport(ws));
      // 无服务端绑定：调用只能靠传输终态落定——坏帧前永挂，坏帧后必须 DISPOSED。
      // 回归面（R20 P1-A）：JSON.parse 在 handler try/catch 外 → uncaughtException
      // 崩进程且 onClose 不触发 → pending 永挂（或拖到 timeout 才 TIMEOUT）。
      const pending: Promise<string> = client.invoke('diy.x.y', {}, { timeout: 3000 }).then(
        () => 'resolved',
        (e: { code?: string }) => `rejected:${e?.code}`,
      );
      await sleep(30);
      wss.clients.forEach((peer) => peer.send('not-json'));
      await expect(pending).resolves.toBe('rejected:DISPOSED');
      ws.close();
    } finally {
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });

  it('已关闭的传输再注册 onClose 立刻回调（不永远挂着）', () => {
    const wsLike = { send() {}, on() {} };
    const t = new WsTransport(wsLike);
    t.close();
    let called = 0;
    t.onClose(() => {
      called += 1;
    });
    expect(called).toBe(1);
  });
});
