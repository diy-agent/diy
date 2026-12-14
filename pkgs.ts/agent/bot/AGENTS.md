# @diy-agent/bot — bot 实体（身份 + 会话归属）

> 全仓契约见**仓库根 `AGENTS.md`**。本包**不认识 room / task 内核**：
> 身份只是 `BotConfig`，会话归属只是 session 目录里的一个 `bot.json`；
> ##505 起**对话编排**（`createBotChat`：send / snapshot / 模型解析）也住本包 —— 会话是 bot 的内部技术。

## 一句话

一个 bot = **一个身份（`BotConfig`）+ 一堆属于它的会话**。会话是主体，bot 只是标签：
删 bot 不删会话，会话可以没有 bot。

## 长期会话（##498）

chat 以 bot 为中心之后，「一个 bot 一条长期对话」：

```ts
const ref = await bot.primary(); // 第一次建 + 把 id 写回 bot.json；之后幂等
```

- 写回 `primarySessionId`（`bot.json` 的一个字段），重启后 `primary()` 还是同一条
- 会话目录被外部删了（`ownerOf` 认不出）⇒ 下一次 `primary()` 重建一个，不返回幽灵 id
- `newSession()` 保留为**原语**（`primary()` 内部就用它）；chat UI 不再暴露 —— 产品上没有「新建会话」
- **删 bot 时的级联删会话是应用策略**：`createBotChat` 的 `removeBot` 做级联；底层的 `Bot` 原语只删 `bots/<id>/`

## 存储方向（##480）

bot 默认**活在内存里**：`createBot({ config })` 不传 store 就用本包的 `createMemoryBotStore()`。
要落盘由**装配器**实例化后传进来（`createFileBotStore({ home, sessionsDir })`）。
**不用策略枚举 / switch 分派**（代码里没有策略字符串分派）：将来加远程 store 只是多一个构造器。

2026-12-14（#73 批 2）把 `createBotChat` 也收成同一口径：身份 / 会话 / meta 三样
**缺省全内存**，`persist: true` 才换文件版（对照验证 / 排障用的显式开关）。
于是「内存 bot 不碰盘」是缺省行为、一条断言就能测住 —— 不再靠装配器记得不传 `botStore`。

## 落盘形态（方案 B）

```
<home>/bots/<botId>/bot.json            BotConfig（id / name / instructions / model / primarySessionId? / reasoningEffort? / maxOutputTokens? / createdAt / updatedAt）
                                        旧字段名 `persona` 读兼容 → instructions（store-fs）
<sessionsDir>/<sessionId>/bot.json      { "botId": "<botId>" }   ← 归属
```

为什么归属记在 session 目录而不是 `bot.json` 里存 `sessionIds`：
**session 是主体**，bot 是它的一条属性；反过来存会让删 bot 连带丢数据、多 bot 共享会话也难做。
`sessionsDir` 由宿主指定（apps/chat 是 `<home>/sessions/chat`；缺省 `<home>/sessions`）。

## 硬约束（判据）

1. **源码里 `grep -c room` = 0**（`tests/bot.test.ts` 静态扫）；也不 import `@diy-agent/session` / `electron` / `@diy-agent/task`。
   `src/store-memory.ts` 同样不 import 任何 `node:*`（零落盘是编译期可见的事实）。
2. 删 bot 只删 `bots/<id>/`，会话目录一个不动。
3. `sessionsOf(botId)` 只返回归属该 bot 的会话。
4. 记忆接口**先留空**（##469 body 明确：这一刀不做记忆）。
5. 人物 schema 唯一源在本包（##470）：persona 相关的 `z.object` 只允许出现在 `src/persona.ts`；
   diy-app 的 `src/shared/persona.ts` 只许 re-export（`@diy-agent/bot/persona`）。
6. **模型配置是唯一允许的外部输入**（2026-12-14，#73 批 2）：要模型就读
   `@diy-agent/model-runtime`（它不依赖任何 store）。身份 / 会话 / 事件一律内存 ——
   迁移阶段的临时 bot 连库都不存在，所以「必须开库才能建 bot」的依赖都是错的。

## 取法

- `diy facts brief rule` — 全局硬约束
- 需求真源：`tests/bot.test.ts` + ##469 body
