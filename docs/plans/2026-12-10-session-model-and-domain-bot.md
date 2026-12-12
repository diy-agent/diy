# 会话模型重构计划 v2 —— 简化系统

> 状态：候选 —— 执行中（用户已定序 **B → C → D → E**，A 先做；已落地的几刀见 §7）
>
> v1 见同分支历史。v2 按用户 2026-12-10 的两条大目标重排：
> **① 把 room 的事件都搬到「单 agent 会话事件」里；② 减少会话事件里 start/end 这类状态。**

## 0. 简化到什么程度算完

<!-- numbers-ok: 一次性盘点 —— 2026-12-10 对生产 `~/.diy2/diy2.db` 的 `.backup` 副本查询所得，每次开工前现查 -->
| 指标 | 今天 | 目标 |
|---|---|---|
| 事件 kind 种类 | 13 种 | ≤ 8 种（去掉 `delivery.queued/working/delivered`、`*.journal` 三种） |
| 以 room 为主体的东西 | `room_members`（91 行）、`room_status`（0 行）、`RoomActor` 房级内存、`roomId` 命名（421 处） | 0：`room_members`/`room_status` 删、运行时状态进 `BotSession`、改名 `domainId` |
| 会话能自己回答 | 说了什么 / 读到哪 | 再加两个：哪一轮没跑完（`turn_open`）、哪条没送到（`delivery.failed`） |
| 概念词表 | 领域 / room / bot / session 四个词 | **两个**：领域（= bot = 会话） |

## 1. 四条判据（先定判据，再动代码）

1. **两本账**：概念的**业务账**（它自己的表，可 UPDATE、可统计）≠ **会话账**（`events` + transcript，append-only）。
   job 表 8 个状态 → 会话里 3 条，就这个意思。
2. **领域与事件是两条轴**：`turn` 有统计聚合物，不代表这些统计要进事件表；它的 `start`/`end` 若真需要被 UI 明显感知，投递也没问题。
3. **流只有一张**：`events`，靠 `kind` 前缀分子类型，扩展字段进 `data`。不按 turn / step 拆表。
4. **进事件的判据 = 会话里需要看见 / 需要恢复**；中间态（跑到第几步 / 正在处理谁 / 排队中）永远不投。

## 2. room 现在承担什么，各自去哪

| 它干的 | 数据在哪 | 重构后 |
|---|---|---|
| 消息容器 | `entity_items.entity_id`（= task/project/flow_run 的 id） | 不变（键本来就是领域 id） |
| 谁在这个房 | `room_members`（单成员，纯副本） | **删**，读 `bots.domain_id` |
| 这一摊停没停 | `room_status`（0 行，从没被用过） | 删表；制动进 `BotSession` |
| 侧栏那一行 | `listRooms()` 从 task/project/flow_runs 投影 | 不变（只是投影） |
| 已读水位 | `room_read`（人 vs 领域） | 保留，键仍是领域 |
| 运行时状态 | `RoomActor` 的 order / persisted / turnOfTool / turnSeq / gate / human | 搬进 `BotSession`，`RoomActor` 退成转发壳 |
| 事件 | **没有一条以 room 为主体**（13 种全是 task/project/workflow） | 天然满足目标 ①，只需把「投递到会话」的那几条收口 |

结论：**目标 ① 不是搬家，是收口** —— 事件已经在领域上，要搬的只有「哪些事件该投递到会话」这一层判断。

## 3. 五步重构（依赖顺序，每步能单独上线）

### 步 A：给会话一个自己的号（前置，其它步都依赖）

- `events` 加 `room_seq`（每房从 1 递增，与 `room_entries` 共用一个分配器；存量回填）
- 读端切：`saved.logSeqs` / `hasInContext` 用它
- **顺带解锁**：`room_entries` 派生（storage-convergence 第 1b 步当时就卡在「派生会让房内号后移 → 水位误判」）
- 判据：每房 `room_seq` 连续无洞；派生 `roomEntries()` 与表逐条相等；重启后 0 条重复进上下文

### 步 B：会话事件收口（目标 ①）

- 投递：只把 `failed` / `cancelled` 投递成事件；`deliveries` 表**保留**（它自己的 8 个状态照记）
- 账本 / 日志：**停投递**（u236：切 `room.ts:1533` / `:1567` 两处 `sayEvent` + `tools/units.ts:43` 的宿主回调）；UI 账本页 / 日志栏照旧读表与 `<type>.journal`
- 判据：时间线与下一轮上下文里不再出现账本 / 日志卡片；`events` 里 `delivery.*` 只剩 `failed` / `cancelled`；账本页/日志栏功能不变

### 步 C：减少 start / end（目标 ②）—— **核对完，无改动**

- 结果类：读聚合表（`turn_settlements` 一行一轮、`flow_step_runs` 一步一行；实测 0 行 running）
- 过程类：默认不投；若 UI 要「明显感知」，只投**单条 `end`（带 startedAt）**，不投成对的 start/end
- 保留唯一例外：`turn_open` —— 它是「哪一轮没收尾」的一行表，不是事件
- 判据：`events` 里没有 `*.start` / `*.end`（除非登记进白名单）；kill -9 后重启能认出未收尾的轮
- **核对结论（2026-12-10）**：这一条本来就已经成立 —— ① 库里根本没有 `turn.start` / `turn.end`
  事件（只是 RPC 广播，UI 的轮次尾注与 `flow.ts` 的 `onTurnEnd` 都靠它，**删不得**）；
  ② 工作流阶段也没有成对的 start/end：`flow_step_runs` 一行一个终态，阶段开始就是那轮 bot 的 prompt，
  结束对 bot 阶段压根没有通知、对人阶段是一条「进入「x」阶段 —— 等人确认」。所以 C 的活儿
  从「减少」变成「核对」，将来真要过程可见再按「单条终态 + `startedAt`」加。

### 步 D：把 room 的壳剥掉（目标 ①）

- 删 `room_members`（`members()` 读 `bots.domain_id`）；`room_status` 删表（**用户 2026-12-10 裁：先不动** —— 它生产 0 行、代码里没有生产者，而 u57 那条需求正是要它，两条口径打架，先挂着）
- 房级运行时状态进 `BotSession`；`RoomActor` 退成转发壳（形状不动、测试不动）
- `roomId` → `domainId` 改名（421 处，纯机械）
- 判据：`rg room_members` = 0；`room_status` 不存在；行为与改名前逐条一致（现有测试全绿）

### 步 E：把「一领域一 bot」变成硬约束

- 每个 bot 补 `entities` 行 + `bots.id REFERENCES entities(id)`；修 3 个悬空 `domain_id`
- 事件 kind 白名单 guard：登记表 `src/event-kinds.ts` + 未登记就念一句（**照写不拦**；要收紧到硬拦等登记表稳一轮）
- 判据：两个 LEFT JOIN 挂空 = 0；新增未登记 kind 时 check 失败

## 4. 收益与代价

| 收益 | 代价 |
|---|---|
| 事件 kind 13 → 8；「什么该进会话」有唯一判据 | 想「看投递排队中」只能问运行时，库里没有 |
| room / session 两个词退休，概念只剩「领域」 | `roomId` 改名 421 处，一次性大 diff |
| 恢复逻辑只剩两条判据（`turn_open` + `delivery.failed`） | 崩溃窗口内同一轮可能重放一次（幂等，需测试钉住） |
| 日志栏不再被机器噪音淹没 | 账本变更在会话里不可见（只有账本页可见） |

## 5. 不做的事

1. 不按 turn / step 拆事件表（会退化成跨表比顺序）
2. 不给中间态建事件（queued / working / 跑到第几步）；边界按需投且登记白名单
3. 不动领域 id（`bot-<domain>` 与领域 1:1，改主键收益抵不上迁移风险）
4. 不合并 `RoomActor` 与 `BotSession`（收益来自「单 session」，步 D 就已拿到）
5. 不迁 `entity_items` / `artifacts` / `events` 的键（已经是领域 id）

## 6. 待拍（已定 / 仍挂着）

1. ~~开工顺序~~ → **用户 2026-12-10 裁：B → C → D → E**（A 先做）
2. ~~步 C 的 UI 选择~~ → **用户跳过，按「先核对、要过程可见再加单条终态」处理**（核对结论：无改动可做）
3. ~~#831（deliveries 派生对账）~~ → **用户裁：直接关**（`gh pr close 831`）；新口径下它要验的「完整状态机折叠」已不存在
4. **仍挂着**：`room_status` —— u57 要它、12-10 的新口径要删它，用户裁「先不动」

## 7. 执行进度

| 步 | 落地 | 内容 |
|---|---|---|
| A | PR #841（`756e6817`） | `events.room_seq` + 唯一写入口 `insertEvent` + 迁移 075 回填 |
| B | PR #843（`387a384f`） | 账本 / 日志不再投递进会话窗口（u236） |
| B | PR #846 | 投递只把 `failed` / `cancelled` 落成事件（u234 ④） |
| C | — | 核对完，无改动（见上） |
| D-1 | PR #844（`921ad0bc`） | 删 `room_members`，成员由 `bots.domain_id` 派生 |
| D-2 | — | `room_status`：用户裁「先不动」 |
| D-3 | — | `roomId` → `domainId` 改名：未做（评审：风险高收益低，放最后） |
| E-1 | PR #845 | bot 补身份行 + `bots.id` 外键（迁移 077；生产快照实测全部补齐，悬空归属已软删） |
| E-2 | PR #847 | 事件类型登记表 + 未登记念一句（`src/event-kinds.ts`） |

判据都取在**生产库快照**（`VACUUM INTO` 副本）上跑一遍迁移 + 对账，不是只看测试绿。

## 8. 2026-12-11 复盘：还剩几层壳（重新想一遍）

<!-- numbers-ok: 2026-12-11 对生产副本 /tmp/v5.db（跑完 083/084/085 的那份）一次性盘点；表名 / 行数是那一刻的 -->
判据同上：只数「同一件事存了两份」的东西，不按表数量削。

### 8.1 §0 目标表的现状

| 指标 | 目标 | 今天 | 差在哪 |
|---|---|---|---|
| 以 room 为主体的东西 | 0 | `room_members` 已删、`room_status` 已删、`room_entries` 已退役（改成 item 的派生视图）；**只剩 `roomId` 这个名字** | 命名（1208 处），纯机械，性价比最低 |
| 事件 kind 种类 | ≤ 8 | 登记表 11 种：`delivery.failed/cancelled`、`ask.asked/answered/cancelled`、`task.unit.added/updated/dropped`、`task.journal`/`project.journal`/`workflow.journal` | 三本日志是同一件事；`ask.cancelled` 与 `ask.answered` 是同一张卡的两个终态 |
| 会话能自己回答 | 说了什么 / 读到哪 / 哪轮没收尾 / 哪条没送到 | 四条都在（`entity_items` / `bot_room_cursors` / `turn_open` / `delivery.failed`） | 但「读到哪」与「哪轮没收尾」各是两张表 |

> 生产里 `delivery.queued/working/delivered` 那 3594 条是**历史**（072 回填 + #846 之前写的）；
> 代码里已经没有这三个的写方（只留 `delivery.failed` / `delivery.cancelled`）—— 也就是说
> 「13 种」这个数字今天只剩历史行，往前写的是 11 种。

### 8.2 候选（按性价比排）

| # | 砍什么 | 证据 | 代价 / 判据 |
|---|---|---|---|
| 1 | **删死表 `inbox`**（0 行、代码里 0 处引用；是 actor 时代留下的表，`createSchema` 早就不建它了） | 2026-12-11 复核：`rg inbox` 在 `pkgs.ts` / `apps/diy2` 里 0 命中 | 小：一条 `DROP TABLE`；判据 = 新库不再有这张表、老库跑完迁移后也没有 |
| 2 | **「读到哪」收成一处**：`bot_room_cursors`（55 行，迁移 035 建的老表）**代码里 0 读写** ⇒ 直接删；`entity_read`（59 行）是唯一水位（人的未读角标），bot 的水位在会话 journal 的 `logSeqs` | 2026-12-11 复核：`rg bot_room_cursors` 只剩 035（建表）与 081（换 bot id）两个迁移文件 | 小：一条 `DROP TABLE`；判据 = 未读角标不变（`unreadByRoom` 只读 `entity_read`） |
| 3 | **「一轮」并一张**：`turn_open`（3 行，开着的轮）+ `turn_settlements`（1562 行，收尾的轮）→ 一张 `turns`（`ended_at IS NULL` = 未收尾；部分唯一索引保证一个 bot 只有一轮没收尾） | 两张表的键说的是同一件事（entity + bot + turn） | 2026-12-11 已做（PR #872，迁移 089）：`openTurn` 先删旧的开行再 UPSERT、`saveSettlement` 对同一行收尾；`usageSummary` 本来就 `ended_at IS NOT NULL`，读端口径不变 |
| 4 | **事件 kind 11 → 8**：`task.journal`/`project.journal`/`workflow.journal` → 一条 `journal`（`data.type` 带类别）；`ask.cancelled` 并进 `ask.answered`（终态 + `data.reason`） | 三本日志的读法是同一段代码（`journalOf`），只是 scope 不同 | 小：读点 3 处 + 迁移（历史行不改，读路径兼容）；判据 = 日志栏三处显示不变、ask 卡片的三态不变 |
| 5 | 命名：`roomId` → `domainId`（**1208 处**，早先估的 421 是旧数） | `rg -c roomId` | 大 diff、零行为收益；建议**不做**，或最后一次性机械替换 |

### 8.3 建议顺序

**1 → 4 → 2 → 3，第 5 条不做**。理由：前两条是「删掉不用的东西」，风险接近零、还能把词表和读点先理顺；
`read_cursor` / `turns` 才是真正动数据的，放后面，且各自有可量化的判据（未读角标、重启恢复）。

### 8.4 不做 / 待核

- **`flow_specs` 不是死表**（2026-12-11 复核纠正）：它是 spec 读取链的中间一层（磁盘最新版 → **库** → 内置常量），
  而 `flow.specSave` / `specDrop` 仍然写它（`apps/diy2/server/app.ts:2515` / `:2519`）。生产 0 行只说明没人从界面改过定义，
  不代表这条路没人走。要删它得先把「改定义」改成直接落盘，属于功能改动，不是清理。
- **`entity_links` 也不是死表**：`links.list` / `links.add` / `links.remove` 三个 RPC 在 `app.ts:2798-2808` 都还在，
  只是这个实例没用过（0 行）。删它 = 删一个功能，得单独拍。
- **不合并 `bots` 与 `entities`**：它们今天 1:1，但 `bots` 有模型 / 状态 / 性格这些业务列，合进去等于把身份表变成大宽表。
- **`flow_step_runs`（31 行）与 `turn_settlements`（1562 行）不是同一件事**：前者是「这一步的结论与输入」（业务账），后者是「这一轮的用量与结算」—— 核过，保留。
- `deliveries`（3475 行）继续留着：它是可 UPDATE 的业务账，事件里只留 failed / cancelled 两条（v2 §5 已定）。

## 9. 2026-12-12 · `bots` 每一列的读端（u249 c6 收尾）

<!-- numbers-ok: 2026-12-12 对生产副本 /tmp/cp258-a/diy2.db（跑完 098 的那份，96 行 bots）盘点 -->
判据：**一列能指名读端就留，指不出来就删**。九列里删掉一列（`created_at`，迁移 099）。

| 列 | 读端 | 生产取值（96 行） |
|---|---|---|
| `id` | 主键；一房一 bot 之后**就是领域 id**（`readMembers` 拿它当「谁在这个房」） | 全不重复 |
| `type` | `BotRow.domainType`（`db.ts` `readBots`）→ `defaultBotTraitsOf(row.domainType)`（`bot-identities.ts:42`）出颜色 / 人格；也是「这个实体是什么」在删掉 `entities` 之后的**唯一一份** | task 86 / project 7 / global 1 / flow-stage 2 |
| `model_key` | `bots.setModel` 写；会话建模（`room.ts` 的 `bot.modelKey` → `BotSession`）读 | 存在（少数靠缺省） |
| `deleted_at` | 软删戳；`readBots` 的 `WHERE deleted_at IS NULL`、`ensureBot` 的复活判据、`softDeleteBot` | 0 行已删 |
| `color` | 头像色：`room-log.ts:205`（日志作者）、`chat-core/timeline.ts:297`（消息作者）、`mention.ts:50`、`session.ts:2131`（系统消息 author） | `#c084fc` 56 / `#7cc4ff` 26 / `#a3e635` 14 |
| `instructions` | 人格段：`protocol/room.ts:51` → `persona` → `agent.ts:246` 进系统提示；`effectivePersonaOf` 让房间可以覆盖 | 7 种长度（0~24 字） |
| `reasoning_effort` | `BotRow.reasoningEffort` → `setBotModel` 写、请求参数读 | `low` 84 / null 12 |
| `state` | 生命周期：`active` / `stopped`，`roomStatusOf` 与 `flow_runs` 派生的状态合起来出「在跑 / 停住」 | active 94 / stopped 2 |
| ~~`created_at`~~ | **零读端** → 099 删掉 | 只被 `ORDER BY created_at, rowid` 参考，而那处排序不影响结果 |

**为什么 `created_at` 判死**：`BotRow.createdAt` 建出来没有一个消费方（协议下发的 `Bot` 只有 id / name / color / persona / modelKey）；
唯一一处 SQL 是 `readMembers()` 的排序，而它只是把 id 逐行塞进 map（一房一个 bot，每个房间的数组只有一项）。
`readEntity()` 里 bots 分支随之改成不返回 `createdAt`（`EntityRecord.createdAt` 变可缺省 —— 它的消费方只看 `type`）。

**做法上的两点**：
1. 先「逐列点名读端」再动手：这份表本身就是验收物 —— 下次有人问「这列能删吗」，不用再翻一遍代码。
2. 用 `ALTER TABLE … DROP COLUMN`（SQLite 3.35+）而不是重建表：本列无索引、无约束引用，
   重建 `bots` 反而要再走一遍 u249 那次「外键顺序」的坑（见 §8 上方的 093 复盘）。
   代价是**建表语句（`createSchema`）里还留着这一列给历史迁移用** —— 新库照样 003 建出来、099 再删掉，两条路殊途同归。
