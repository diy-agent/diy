# 会话模型重构计划 v2 —— 简化系统

> 状态：草稿 v2（方向与判据已对齐，待用户拍开工顺序）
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

### 步 C：减少 start / end（目标 ②）

- 结果类：读聚合表（`turn_settlements` 一行一轮、`flow_step_runs` 一步一行；实测 0 行 running）
- 过程类：默认不投；若 UI 要「明显感知」，只投**单条 `end`（带 startedAt）**，不投成对的 start/end
- 保留唯一例外：`turn_open` —— 它是「哪一轮没收尾」的一行表，不是事件
- 判据：`events` 里没有 `*.start` / `*.end`（除非登记进白名单）；kill -9 后重启能认出未收尾的轮

### 步 D：把 room 的壳剥掉（目标 ①）

- 删 `room_members`（`members()` 读 `bots.domain_id`）；`room_status` 删表
- 房级运行时状态进 `BotSession`；`RoomActor` 退成转发壳（形状不动、测试不动）
- `roomId` → `domainId` 改名（421 处，纯机械）
- 判据：`rg room_members` = 0；`room_status` 不存在；行为与改名前逐条一致（现有测试全绿）

### 步 E：把「一领域一 bot」变成硬约束

- 每个 bot 补 `entities` 行 + `bots.id REFERENCES entities(id)`；修 3 个悬空 `domain_id`
- 事件 kind 白名单 guard 进 `./sha.sh check`（没人能悄悄加临时态事件）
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

## 6. 待拍

1. **开工顺序**：建议 A → B → E → C → D（A 是前置；B/E 小且独立；C 看 UI 是否有「过程可见」需求；D 改动最大）
2. **步 C 的 UI 选择**：turn / step 要不要「过程可见」（要的话只投单条 `end`）
3. **#831（deliveries 派生对账）**：按新口径应瘦身为「failed 名单」，合或弃
