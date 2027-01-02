/**
 * ctx.test.ts — 调用上下文（ctx）：带 ctx 类型的 schema 工厂 + 两端 context 处理器
 *
 * 规格（对应用户对谈里定下的 5 条）：
 *   ① `RpcSchema.of(ctxSpec)` 返回带 ctx 类型的工厂；`.with(derivedField<T>('x'))` 扩展一层（原工厂不变）
 *   ② 字段分两类：wire（header 上带、zod 校验）与 server 派生（provider 算出来的对象）
 *   ③ handler 的 `opts.ctx` 由节点所用工厂推导（强类型，无需断言）
 *   ④ `server.use({ context })`：provider 签名 `({ ctx, input, path, signal }) => T`，按 `.with()` 链序执行，
 *      抛错 = 调用失败；树里用到的派生字段缺 provider → 编译期 + 启动期拦
 *   ⑤ 客户端 `context` 处理器（`createScopedClient` / `createTypedClient`）→ 填 header → 信封带给服务端
 *
 * 存量静态 `RpcSchema.group/unary/...` 仍可用：TCtx = CallContext、无派生字段。
 */
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ChannelClientBinding,
  ChannelServerBinding,
  RpcError,
  RpcSchema,
  createScopedClient,
  createTypedClient,
  ctxField,
  defineContext,
  derivedField,
  type CtxProvidersOf,
  type HandlersOf,
  type ServerBinding,
  type WireCtxOf,
} from '../src/core/index';
import { channelHarness, httpHarness, wsHarness } from './harness';
import { createMemTransportPair } from './helpers';

// ═══════════════════════════════════════════════════
//  示例定义（共享）：wire 字段 + 两层派生字段
// ═══════════════════════════════════════════════════

interface User {
  readonly name: string;
  readonly role: 'admin' | 'guest';
}

interface Room {
  readonly id: string;
}

/** 应用自定义的基础 ctx（wire 字段：客户端填、header 传、服务端 zod 校验） */
interface AppCtx {
  readonly requestId?: string;
  readonly chatId?: string;
  readonly jwt?: string;
}

const appContext = defineContext<AppCtx>({
  requestId: ctxField(z.string().optional()),
  chatId: ctxField(z.string().optional()),
  jwt: ctxField(z.string().optional()),
});

const base = RpcSchema.of(appContext);
const withUser = base.with('user', derivedField<User>()); // jwt → user
const withRoom = withUser.with('room', derivedField<Room>()); // user / chatId → room

const demoApi = base.group({
  children: {
    math: base.group({
      children: {
        /** 不要求派生字段（ctx = AppCtx） */
        add: base.unary({
          input: { a: z.number(), b: z.number() },
          output: z.number(),
          desc: 'a + b',
        }),
        /** 要求 user（ctx = AppCtx & { user: User }） */
        whoami: withUser.unary({ input: {}, output: z.string() }),
        /** 要求 user + room（ctx = AppCtx & { user: User } & { room: Room }） */
        roomAdd: withRoom.unary({
          input: { a: z.number(), b: z.number() },
          output: z.object({ room: z.string(), sum: z.number(), by: z.string() }),
        }),
      },
    }),
    /** 流式方法也走同一套 ctx */
    ping: withUser.serverStream({ input: {}, output: z.string() }),
  },
});

type DemoApi = typeof demoApi;

/** 服务端 handlers + context（provider 记录执行顺序；room 从 input / ctx 取 chatId） */
function useDemo(
  binding: ServerBinding,
  order: string[] = [],
  extra?: { onWhoami?: () => void },
): void {
  binding.use({
    prefix: 'demo',
    api: demoApi,
    context: {
      // user：wire 的 jwt → User；验不过直接抛（= 整个调用失败）
      user: ({ ctx }) => {
        order.push('user');
        if (!ctx.jwt) throw new RpcError('UNAUTHENTICATED', '缺 jwt');
        return { name: 'alice', role: ctx.jwt === 'admin' ? 'admin' : 'guest' };
      },
      // room：能看见上一环的 ctx.user + input（已过 zod）；也能拿到 path / signal
      room: ({ ctx, input, path, signal }) => {
        order.push(`room:${ctx.user?.name ?? '-'}:${path}`);
        expect(signal).toBeInstanceOf(AbortSignal);
        const chatId = ctx.chatId ?? (input as { chatId?: string }).chatId;
        if (!chatId) throw new RpcError('NOT_FOUND', 'no such room');
        return { id: chatId };
      },
    },
    handlers: {
      math: {
        add: ({ input }) => input.a + input.b,
        whoami: ({ ctx }) => {
          extra?.onWhoami?.();
          return `${ctx.user.name}/${ctx.user.role}`;
        },
        roomAdd: ({ ctx, input }) => ({
          room: ctx.room.id,
          sum: input.a + input.b,
          by: ctx.user.name,
        }),
      },
      ping: async function* ({ ctx }) {
        yield `pong:${ctx.user.name}`;
      },
    },
  });
}

const ALL_HARNESSES = [
  ['channel(in-memory)', channelHarness],
  ['http2', httpHarness],
  ['ws', wsHarness],
] as const;

describe.each(ALL_HARNESSES)('ctx 端到端：%s', (_name, h) => {
  it('客户端 context → header → wire ctx；provider 按链序算派生字段；handler 拿到强类型 ctx', async () => {
    const { binding, client, dispose } = await h.start();
    try {
      const order: string[] = [];
      useDemo(binding, order);

      const demo = createScopedClient({
        api: demoApi,
        client,
        prefix: 'demo',
        context: () => ({ jwt: 'admin', chatId: 'c-9' }),
      });

      // ① 不要求派生字段的节点：不跑任何 provider，wire 字段照样进 ctx
      expect(await demo.math.add({ a: 1, b: 2 })).toBe(3);
      expect(order).toEqual([]);

      // ② 要求 user：只跑 user
      expect(await demo.math.whoami({})).toBe('alice/admin');
      expect(order).toEqual(['user']);

      // ③ 要求 user + room：按链序 user → room；room 能看见 ctx.user
      order.length = 0;
      expect(await demo.math.roomAdd({ a: 2, b: 3 })).toEqual({
        room: 'c-9',
        sum: 5,
        by: 'alice',
      });
      expect(order).toEqual(['user', 'room:alice:demo.math.roomAdd']);

      // ④ 流式方法同一套 ctx
      order.length = 0;
      const handle = await demo.ping({});
      const chunks: string[] = [];
      for await (const c of handle) chunks.push(c);
      expect(chunks).toEqual(['pong:alice']);
      expect(order).toEqual(['user']);
    } finally {
      await dispose();
    }
  });

  it('静态参数一次给齐：base.withContext(fn) 绑定动态 context，每个 bot 各一个 client', async () => {
    const { binding, client, dispose } = await h.start();
    try {
      useDemo(binding);
      // 静态：api / client / prefix 只给一次
      const baseClient = createScopedClient({ api: demoApi, client, prefix: 'demo' });
      // 动态：每个 bot / 每次会话各自一组 context
      const adminApi = baseClient.withContext(() => ({ jwt: 'admin' }));
      const guestApi = baseClient.withContext(() => ({ jwt: 'guest' }));

      expect(await adminApi.math.whoami({})).toBe('alice/admin');
      expect(await guestApi.math.whoami({})).toBe('alice/guest');
      // 静态信息沿用
      expect(adminApi.prefix).toBe('demo');
      expect(adminApi.api).toBe(demoApi);
      // 可继续换 context（返回新 client，不动原来的）
      const reswapped = adminApi.withContext(() => ({ jwt: 'guest' }));
      expect(await reswapped.math.whoami({})).toBe('alice/guest');
      expect(await adminApi.math.whoami({})).toBe('alice/admin');
      // base 本身没绑 context → 不带 header（缺 jwt → UNAUTHENTICATED）
      await expect(baseClient.math.whoami({})).rejects.toMatchObject({
        code: 'UNAUTHENTICATED',
      });
    } finally {
      await dispose();
    }
  });

  it('客户端 context 可以是 async；每次调用前求值（header 按次带）', async () => {
    const { binding, client, dispose } = await h.start();
    try {
      useDemo(binding);
      let n = 0;
      const demo = createScopedClient({
        api: demoApi,
        client,
        prefix: 'demo',
        context: async () => ({ jwt: ++n === 1 ? 'admin' : 'guest' }),
      });
      expect(await demo.math.whoami({})).toBe('alice/admin');
      expect(await demo.math.whoami({})).toBe('alice/guest');
    } finally {
      await dispose();
    }
  });
});

// ═══════════════════════════════════════════════════
//  失败 / 装配校验 / wire 校验 / 存量兼容
// ═══════════════════════════════════════════════════

describe('ctx 规则', () => {
  it('provider 抛错 = 调用失败（RpcError 原样传回）；handler 不跑', async () => {
    const { binding, client, dispose } = await channelHarness.start();
    try {
      let handlerRan = false;
      useDemo(binding, [], { onWhoami: () => (handlerRan = true) });
      const demo = createScopedClient({
        api: demoApi,
        client,
        prefix: 'demo',
        context: () => ({}), // 没带 jwt → user provider 抛 UNAUTHENTICATED
      });
      await expect(demo.math.whoami({})).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
      expect(handlerRan).toBe(false);
    } finally {
      await dispose();
    }
  });

  it('provider 抛错可在链中间（room 找不到 → NOT_FOUND，user 已跑过）', async () => {
    const { binding, client, dispose } = await channelHarness.start();
    try {
      useDemo(binding);
      // 不提供 jwt 之外的 chatId：room provider 抛 NOT_FOUND
      const demo = createScopedClient({
        api: demoApi,
        client,
        prefix: 'demo',
        context: () => ({ jwt: 'guest' }),
      });
      await expect(demo.math.roomAdd({ a: 1, b: 1 })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    } finally {
      await dispose();
    }
  });

  it('wire 字段 zod 校验失败 → INVALID_ARGUMENT', async () => {
    const { binding, client, dispose } = await channelHarness.start();
    try {
      useDemo(binding);
      const demo = createScopedClient({
        api: demoApi,
        client,
        prefix: 'demo',
        context: () => ({ jwt: 123 as unknown as string }),
      });
      await expect(demo.math.whoami({})).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    } finally {
      await dispose();
    }
  });

  it('树里用到的派生字段缺 provider → server.use 当场抛（启动期兜底）', () => {
    const binding: ServerBinding = new ChannelServerBinding(createMemTransportPair()[0]);
    expect(() =>
      binding.use({
        prefix: 'demo',
        api: demoApi,
        // 故意只给 user（绕过类型用 as never）：运行期必须拦住
        context: { user: () => ({ name: 'x', role: 'guest' }) } as never,
        handlers: {
          math: {
            add: ({ input }) => input.a + input.b,
            whoami: ({ ctx }) => ctx.user.name,
            roomAdd: ({ ctx, input }) => ({
              room: ctx.room.id,
              sum: input.a + input.b,
              by: ctx.user.name,
            }),
          },
          ping: async function* () {
            yield '';
          },
        },
      }),
    ).toThrow(/缺少 context provider.*room/);
  });

  it('存量静态 RpcSchema（TCtx = CallContext）：无 header 时 ctx 为 {}，调用照常', async () => {
    const [srv, cli] = createMemTransportPair();
    const binding = new ChannelServerBinding(srv);
    const client = new ChannelClientBinding(cli);
    const legacyApi = RpcSchema.group({
      children: {
        hello: RpcSchema.unary({ input: { n: z.number() }, output: z.unknown() }),
      },
    });
    // handler 的 ctx 类型 = CallContext（可选字段）；没 header 时就是空对象
    let seen: unknown;
    binding._on('hello', legacyApi.hello, ({ input, ctx }) => {
      seen = ctx;
      return input.n + 1;
    });
    const api = createTypedClient(client, legacyApi);
    expect(await api.hello({ n: 41 })).toBe(42);
    expect(seen).toEqual({});
  });

  it('类型层：context provider / handler ctx / 客户端 context 都是强类型（编译期检查）', () => {
    // ① 树里的派生字段 → server.use 的 context 必须给全：少 room → 编译错
    type _Providers = CtxProvidersOf<DemoApi>;
    const _ok: _Providers = {
      user: () => ({ name: 'x', role: 'guest' }),
      room: () => ({ id: 'r' }),
    };
    // @ts-expect-error 缺 room provider
    const _missingRoom: _Providers = { user: () => ({ name: 'x', role: 'guest' }) };

    // ② handler 的 ctx：按节点所用工厂推导（whoami 只有 user；roomAdd 还有 room）
    const _whoami: HandlersOf<DemoApi>['math']['whoami'] = ({ ctx }) => {
      void ctx.user.name;
      // @ts-expect-error whoami 只链到 user —— ctx 里没有 room
      void ctx.room;
      return ctx.user.name;
    };
    const _roomAdd: HandlersOf<DemoApi>['math']['roomAdd'] = ({ ctx, input }) => ({
      room: ctx.room.id,
      sum: input.a + input.b,
      by: ctx.user.name,
    });

    // ③ 客户端 context 处理器返回类型 = 树的 wire ctx（AppCtx）
    const _wire: WireCtxOf<DemoApi> = { jwt: 'admin' };
    // @ts-expect-error AppCtx 里没有 uid
    const _badWire: WireCtxOf<DemoApi> = { uid: 'x' };

    void [_ok, _missingRoom, _whoami, _roomAdd, _wire, _badWire];
  });
});
