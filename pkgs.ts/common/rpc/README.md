# @diy-agent/rpc

声明式 RPC：zod schema 定 wire 形状，`defineService` 把它变成**模块化的 API 单元**，
两端各拿一半（服务端 `bind`，客户端 `use`）。

## 快速上手

```ts
// ① 模块里（<pkg>/src/api.ts）
import { z } from 'zod';
import { RpcSchema, defineService } from '@diy-agent/rpc';

export const workbenchRoutes = RpcSchema.router({
  page: RpcSchema.router({
    list: RpcSchema.unary({ input: {}, output: z.array(pageInfoSchema) }),
    invoke: RpcSchema.unary({
      input: { pageId: z.string(), method: z.string(), args: z.unknown().optional() },
      output: z.unknown(),
    }),
  }),
});

export const workbenchService = defineService({
  name: 'diy.ui.workbench', // ← 跨进程契约，改名 = 老客户端全挂
  api: workbenchRoutes,
});
```

```ts
// ② 服务端
workbenchService.bind(server, {
  page: {
    list: async () => listPages(),
    invoke: async ({ input }) => invoke(input.pageId, input.method, input.args),
  },
});

// ③ 客户端（只拿这个模块）
const wb = workbenchService.use(client);
await wb.page.list({});
```

## 调用上下文（ctx）

一次调用的上下文（ctx）分两类字段：

- **wire**：随信封 header 走的可序列化短值（requestId / botId / chatId / jwt…），客户端填、服务端 zod 校验
- **派生**：服务端 provider 算出来的对象（`user: User`、`room: Room`…），按 `.with()` 链序执行

```ts
// ① 定义（两端共享）：带 ctx 类型的工厂 + `.with()` 扩展派生字段
const base = RpcSchema.of(
  defineContext<AppCtx>({
    jwt: ctxField(z.string().optional()),
    chatId: ctxField(z.string().optional()),
  }),
);
const withUser = base.with('user', derivedField<User>()); // ctx = AppCtx & { user: User }
const withRoom = withUser.with('room', derivedField<Room>()); // 再叠 room

const chatApi = base.group({
  children: {
    add: base.unary({ input: { a: z.number() }, output: z.number() }), // ctx = AppCtx
    whoami: withUser.unary({ input: {}, output: z.string() }), // ctx = AppCtx & { user: User }
  },
});
```

```ts
// ② 服务端：context = 派生字段的 provider（树里用到的字段必须给全，编译期 + use 时都拦）
server.use({
  prefix: 'diy',
  api: chatApi,
  context: {
    user: ({ ctx }) => verifyJwt(ctx.jwt), // 验不过 throw RpcError → 整个调用失败
    room: ({ ctx, input, path, signal }) => ..., // 能看 ctx.user / input(已过 zod) / path / signal
  },
  handlers: {
    add: ({ input }) => input.a,
    whoami: ({ ctx }) => ctx.user.name, // ctx 自动 = AppCtx & { user: User }
  },
});

// ③ 客户端：context 处理器 = wire 字段（每调用前求值，随 header 带给服务端）
const chat = createScopedClient({
  api: chatApi,
  client,
  prefix: 'diy',
  context: () => ({ jwt: currentJwt(), chatId }),
});

// 静态参数（api / client / prefix）与动态 context 分开：静态一次给齐，动态按 bot 各自绑
const base = createScopedClient({ api: chatApi, client, prefix: 'diy' });
const botApi = base.withContext(() => ({ jwt: currentJwt(botId), chatId }));
```

- provider 执行顺序：header→wire ctx → input zod 校验 → 按 `.with()` 链序跑派生 provider → handler。
- 线上：信封 `_CallMsg.header`（HTTP 传输走 `x-diy-ctx` 头）。
- 存量静态 `RpcSchema.group/unary/...` 不变：`TCtx = CallContext`（requestId / botId / chatId 可选），无派生字段。
- 用例见 `test/ctx.test.ts`。

## 开发一个 API 的完整步骤

**这一步比以前多了「生成」一环**，但每一步都有它存在的理由。

### 1. 在 `<pkg>/src/api.ts` 里写 schema

```ts
export const myRoutes = RpcSchema.router({
  task: RpcSchema.router({
    get: RpcSchema.unary({
      input: { uri: z.string() },
      output: TaskSchema,
      desc: '按 uri 取一个任务',
    }),
  }),
});

export const myService = defineService({ name: 'diy.task', api: myRoutes });
```

**文件名必须是 `api.ts`** —— `gen-service-types` 按这个约定扫（`<pkg>/src/api.ts`）。

### 2. 跑生成器

```bash
node_modules/.bin/tsx pkgs.ts/common/rpc/scripts/gen-service-types.ts
```

产物：`<pkg>/src/gen/api.generated.d.ts`

```ts
/** Task 的客户端形状 */
export interface TaskClient {
  task: {
    /** 按 uri 取一个任务 */
    get(input: { uri: string }, options?: RpcCallOptions): Promise<Task>;
  };
}
```

**为什么要生成**：`TypedClient<T>` 的类型是 Proxy 下钻的条件类型，IDE 里点进去是一堆中间类型。
生成物把它摊平成接口，读代码 / 看报错都直接。

### 3. 服务端 `bind`

```ts
myService.bind(server, {
  task: {
    get: async ({ input }) => loadTask(input.uri),
  },
});
```

**handlers 的形状 = api 树同构** —— 少写一个方法是**编译期错误**（不是启动时才发现某个 rpc 没人接）。
handler 签名是 `({ input, signal }) => T | Promise<T>`。

### 4. 客户端 `use`

```ts
const task = myService.use(client);
await task.task.get({ uri: 'projects/4/tasks/87' });
```

### 5. 提交时带上生成物

```bash
git add <pkg>/src/api.ts <pkg>/src/gen/api.generated.d.ts
```

**生成物必须进 git**（`.gitignore` 已对 `src/gen/` 开例外）：

- 消费方 clone 后没有类型
- `--check` 永远报过期（磁盘上根本没有文件可比）

## 改了现有 API 之后

```bash
# 1. 改 schema（加字段 / 改类型 / 改 desc）
# 2. 重新生成（必做，否则 check 会红）
node_modules/.bin/tsx pkgs.ts/common/rpc/scripts/gen-service-types.ts
# 3. 跑 check（会校验生成物是否最新）
./sha.sh check
```

**忘了第 2 步会怎样**：`./sha.sh check` 会红（`gen-service-types --check` 已接进全量检查）。
这是**故意**的 —— 生成物用旧的话，类型看着在、其实和实现不一致，比没有类型更危险。

## 命名策略

```ts
renderServiceTypes('Task', api, { naming: 'none' }); // 默认：全内联
```

| 档             | 效果                                                     |
| -------------- | -------------------------------------------------------- |
| `none`（默认） | 全内联 —— 一屏看全，不用跳转                             |
| `all`          | IO + 子接口全具名 —— 报错只显示 `TaskGetInput`           |
| `auto`         | 标量内联、对象具名（主流做法：协议层具名、查询结果内联） |

**选哪个是口味不是能力**。默认取最简的一档，需要时一行配置切回来。

## 常见坑

**① 空 input 调用要传 `{}`**

```ts
list: RpcSchema.unary({ input: {}, output: ... })
await wb.page.list({});    // ← 不能写 list()，zod 会拒 undefined
```

**② 模块名 / 方法路径是跨进程契约**

```ts
defineService({ name: "diy.ui.workbench", ... })
//                    ^^^^^^^^^^^^^^^^ 改名 = 老客户端全挂（同 protobuf 的字段号）
```

**③ `input` 永远是对象，不摊平**

```ts
invoke({ pageId: 'x', method: 'y' }); // ✓
invoke('x', 'y'); // ✗ 永远不这么设计
```

调研过 tRPC / gRPC / GraphQL / JSON-RPC / AWS SDK / Stripe / Prisma —— **全都是对象**。
理由：加字段不破坏老客户端、可选参数不用占位、日志可读、CLI 能生成具名参数。

**④ 同一个 routes 别导出两次**

```ts
export const myRoutes = RpcSchema.router({...});
export const myService = defineService({ api: myRoutes });   // ← 指向同一棵树
```

生成器按**对象身份**去重，两者只生成一份。但如果两棵**不同**的树有同名路径，会撞车。

## 分层

```
RouterSchema.router(...)       纯数据：一棵 procedure 树
  ↓ defineService
Service { name, api, bind, use }   模块单元：名字 + 两端入口
  ↓ renderServiceTypes
*.generated.d.ts               派生类型：给人读的接口
```

**`RpcSchema.router` 只是容器**，不注册、不绑定。它的问题从来不是「是函数」，而是
`router()` 里 `_assignNames` 把「树里的路径」写进 `meta.name` —— 所以树必须一次组装完。
`defineService` 是在它之上加一层名字，不改变这一点。

## 浏览器（WebSocket）

`@diy-agent/rpc/ws` 是 Node 入口（`ws` 的 socket 原生满足 `WsLike`）；浏览器用
`@diy-agent/rpc/ws/browser`：

```ts
import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';

const transport = new WsTransport(await connectWs('/rpc', { timeoutMs: 5000 }));
const client = new ChannelClientBinding(transport);
```

- 浏览器与 Node 只差**形状**：`addEventListener` → `on`、`ArrayBuffer` → 文本；
  协议、请求 id、流、取消完全共用 `transport/ws/transport.ts`。
- 适配器强制 `binaryType = 'arraybuffer'`：blob 只能异步读，会打乱相邻帧的顺序。
- `connectWs` 失败 / 超时**直接 reject**，不藏重连循环（调用方自己退避）。
- `WsTransport.close()` 主动释放连接：浏览器里切标签页 / 重连前要调 —— 同源连接额度
  是按 profile 算的，留着一条死连接就是占额度。

## 测试

```bash
cd pkgs.ts/common/rpc && npx vitest run       # 全量
```

| 文件                          | 覆盖                                                    |
| ----------------------------- | ------------------------------------------------------- |
| `test/service.test.ts`        | `bind` / `use` / 前缀 / 越界 / 缺 handler               |
| `test/service-gen.test.ts`    | `zodToTs` 各构造 / 三种命名策略                         |
| `test/binding.test.ts`        | 四种 stream mode × 各传输                               |
| `test/raw/browser-ws.test.ts` | 浏览器适配 + 真 WebSocket 往返（unary + server-stream） |
| `test/intent.cancel.test.ts`  | 取消传播                                                |
