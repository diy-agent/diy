# BotActor 与 Bot 实体合并（u269）· 方案 · 2026-12-13

> 状态：**候选**（设计定形，等开工）。账本 `#269`。
> 前置：一房一 bot 已完成（u246）、`BotSession` 收敛成日志（u270）、词汇改名（u267 三批）。

## 0. 一句话

**数据实体就是控制器**：一个 bot 加载「自己的行 + 自己的日志」就成为一个可执行的实体，
不再有「actor 拿着一份 bot 数据」这一层。路径从 `room → member → session` 变成 `bot → 日志`。

## 1. 现状（2026-12-13 实测）

| 文件 | 行数 | 它是什么 |
|---|---|---|
| `entity-runtime/src/bot-actor.ts` | **2507** | `BotActor`：一个**房间**的聚合根（37 个公开方法） |
| `entity-runtime/src/bot-engine.ts` | **2258** | `BotEngine`：一个 bot 的会话上下文 + 轮次执行（14 个公开方法） |

`BotActor` 的头注释自己就写着「一个 Chat 拥有的东西」——而一房一 bot 之后，
它拥有的东西**恒等于一个 bot 拥有的东西**：成员恒一个、会话池恒一条、轮次恒一条。
多成员机制（`members` 15 / `member` 19 / `primary` 22 / `setMembers` 5 / `runningBots` 21 /
`queuedByBot` 10 / `runningTurns` 4 / `sessionsInfo` 3，约 **99 处调用**）是 u246 之前
「一房多 bot」留下的，现在全是单元素包装。

## 2. 目标形状

```
Bot（entity-runtime 的类，不是 protocol 的 Bot 数据接口）
├── row         ← bots 表那一行（领域信息：type / model_key / instructions / state …）
├── log         ← bot_messages（SessionLog）读写；压缩、上下文、用量都挂在它上
├── turn        ← 轮次与队列（现在散在 BotActor 的字段里）
├── say / pause / resume / halt / cancel / stop / recover / notifyJobDone
└── （模型调用、工具装配、提问 gate 仍在这里，但**只服务自己**）
```

- **`RoomActor` 这个概念消失**：`apps/diy2` 的 `rooms: Map<string, BotActor>` → `bots: Map<string, Bot>`，
  `actorOf(id)` → `botOf(id)`。房间只剩「地址 + 记录处」（`journal` / `entity_items`）。
- **`BotEngine` 的方法并入 Bot**（`subscribe` / `context` / `ingest` / `snapshot` / `compact` /
  `forceCompact` / `setModelKey` / `setBotName` / `setIdentity` / `selfValue` / `stats` / `compactions`）。
  它就是 bot 的「会话上下文」能力，没有独立身份。
- **命名**：类叫 `Bot`（`entity-runtime` 内），protocol 的 `Bot` 是**数据接口**（前端只看数据、不该拿到方法）。
  两者同名但不同包，import 处一律带包名前缀（`type Bot as BotRow` 之类），可接受。
  若实现中发现混得厉害，退一步叫 `BotRuntime`（语义同样准确：这个实体的运行期）。

## 3. 分批（每批一个 PR，行为不变、测试不变）

1. **删多成员残留**（约 99 处调用）：`members()` / `member()` / `primary()` / `setMembers()` /
   `runningBots()` / `queuedByBot()` / `runningTurns()` / `sessionsInfo()` 退化成
   「这个 bot 自己的那一条」；删 `answeringMemberOf` / `effectivePersonaOf` 的成员分支。
   验收：`rg 'answeringMemberOf|RoomMember'` 归零；`runningBots()` 之类不再返回数组。
2. **合类**：`BotEngine` 的方法并进 `BotActor`，类改名 `Bot`，文件 `bot-actor.ts` → `bot.ts`。
   验收：`rg 'BotEngine'` 归零（或只剩「内部上下文实现」这一处注释）。
3. **装配层改名**：`apps/diy2` 的 `rooms` Map → `bots` Map、`actorOf` → `botOf`、
   `bootstrapRooms` → `bootstrapBots`。验收：`rg 'actorOf|rooms\.get'` 归零。

## 4. 不做

- 会议 / 多 bot 群聊（真 room）：现在零代码，等开工时新建 `room` 包装多 bot 编排，
  **主链不预先为它留接口**（与「不留死表」同一条原则）。
- `flow run` 要不要自己的会话（u268 冻结中）—— 与本文正交。
