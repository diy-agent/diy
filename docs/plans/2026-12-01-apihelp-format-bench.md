# apiHelp 清单格式：候选对比 + LLM 理解力实测 + 定稿（2026-12-01）

状态：**定稿**（分支 `53-apihelp-params`）
用途：记录「apiHelp 该输出什么格式」的实证依据与最终实现。

## 问题

模型走 `run_code` 里的 `api` 调 RPC，但 `api` 是 Proxy（`Object.keys` 为空），只能靠 `apiHelp()` 清单。
改前清单只有 `{path, desc, mode}` —— 知道有哪些方法，不知道传什么参数。

## 候选与实测

同一批 10 道题（覆盖方法选择 + 参数构造），判分用对应方法的 `inputSchema.safeParse` 自动做，
每格式每题 2 次，temperature 0，清单均为全量 52 个方法。

| 格式 | 清单字节 | deepseek-flash | mimo-v2.6-flash | 提示 token（10 题） |
|---|---|---|---|---|
| 现状（无参数） | 3004 | 5/20 | 5/20 | 19–20k |
| CLI 表格（两列对齐） | 7280 | 20/20 | 18/20 | 40–43k |
| 签名行 · 参数列表形式 | 4564 | 20/20 | 20/20 | 28–29k |
| d.ts + JSDoc | 8880 | 20/20 | 20/20 | 51–52k |
| 签名行 + 行内字段说明 | 5695 | 20/20 | 20/20 | 35–36k |
| **签名行 · 对象字面量（定稿）** | **5087** | **20/20** | — | **32k** |

现状的失败模式非常集中：20 次里 13–15 次是「方法选对了，参数缺 `id`」。

## 定稿：对象字面量签名

```
rooms:
  list({})  — 侧栏要的一切：名字 / 未读 / 在跑 / 等回答 / 坏没坏 / 最后活动时间
  post({ id: string, text: string, author: string })  — 以指定 bot 身份往房间发一条（author 必传，跨 bot 通信）
chat:
  wait({ id: string, sinceSeq?: number, timeoutMs?: number })  — 等新条目（长轮询）
  chat({ id: string, text: string, attachments?: {…}[] })  — 发一条消息（受理即返）
attachment:
  get({ ref: {…} })  — 按 ref 取回内容
```

三个视图：

| 调用 | 内容 | 体积 |
|---|---|---|
| `apiHelp()` | 全量签名行（52 个方法） | 5087 B |
| `apiHelp('chat')` | 一个域 | 867 B |
| `apiHelp('rooms.post')` | 详情：签名 + 每参数一行（含 `.describe()` 说明）+ 对象参数子字段 + 返回形状 | ~300 B |

### ⚠️ 必须写成 `{ id: string, ... }`（踩过）

第一版写成参数列表 `post(id: string, text: string, author: string)`，模型照抄成
`api.rooms.post('room-x','hello','bot-abc')` —— 位置参数，zod 报 `expected object, received string`。
RPC 永远是**一个对象入参**，签名就得长得像对象。改成花括号后同一次实验立刻通过。

## 为什么不是 d.ts / CLI 表格

- **d.ts**：只有类型、没有 `desc`（模型靠 desc 判断「该不该用」）；52/52 的出参是 `z.unknown()`，
  返回形状写不出来；还要构建期快照 → 与运行时反射两处可能漂移。
- **CLI 表格**：`generateHelp` 只渲染标了 `cliArg` / `cliOption` 的字段（diy2 一个都没标 → 空表），
  且是 flag 视角、RPC 是对象。改成全字段后体积 7280 B，弱模型上反而多错 2 次（`rooms.post` 与
  `chat.chat` 在表里长得太像）。

CLI 那边只补了一处：字段说明回退到 zod `.describe()`（`cliArg.desc ?? field.description`），
两边吃同一份说明。

## 落地位置

- `pkgs.ts/core/rpc/src/core/_schema-summary.ts`（新）：zod → 字段表 / 对象字面量签名 / 返回摘要。
  必填判据是「包没包 `.optional()`」，**不是** `safeParse(undefined)` —— 后者会把 `z.unknown()` 误判为可选。
- `pkgs.ts/agent/code-runtime/src/api-help.ts`：`apiHelpOf` 填 `sig` / `ret` / `params`。
- `pkgs.ts/agent/code-runtime/src/globals.ts`：`formatApiHelp(items, sel?)` 三视图 + 对象参数子字段展开。
- `pkgs.ts/agent/protocol/src/api.ts`：105 个入参字段补 `.describe()`（改前 0/105），
  `METHOD_DESC` 补齐 11 条缺的、删掉 1 条已不存在的方法。
- `pkgs.ts/core/rpc/src/cli/_parser.ts`：`generateHelp` 的 desc 回退链。

## 端到端验证

`/tmp/e2e.mts`（未入库）：真 `diy2Api` + mem 传输 + `InProcessVmRuntime`。

- A（人写代码）：读清单签名 → `api.rooms.post({ id, text, author })` → 服务端 handler 收到
  `{"id":"room-x","text":"hello","author":"bot-abc"}`，返回 `{"ok":true,"seq":42}`。
- B（模型写代码）：只给清单 + 一句意图，deepseek-flash 写出
  `return await api.rooms.post({ id: 'room-x', text: 'hello', author: 'bot-abc' });` → **outcome=ok**。

## 待办

- 字段说明的价值这批题没测出来（题面已把语义说清）。要测「`id` 是房间还是 bot」这类歧义题才有区分度。
- 出参 52/52 仍是 `z.unknown()`：清单里已标「any（无约束）」不再误报 object，但真形状仍缺。
