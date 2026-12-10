# 会话模型：一份事件流 + 终态聚合（领域就是 bot）

> 状态：草稿（分步计划已成型，待用户拍开工顺序与两处细节）
>
> 承接：`docs/plans/2026-12-09-storage-convergence.md`（表 → 事件流）、
> `docs/plans/2026-11-27-bot-domain-model.md`（bot 作主体）。
> 用户原话定方向：「任务本身就具备 bot 能力，一支股票就是一个 bot session，核心是希望通过概念区分 session」；
> 「投递 session 的意思就是持久化参与会话，你只是个中间状态，为啥要参与会话的持久事件」。

## 0. 目标：三个词收成一个

```
今天：领域(task/stock) ── room 壳 ── bot ── session（一份记忆 + 一个执行内核）
之后：领域 ══ bot ══ 会话（一份事件流 + 一份记忆 + 一个执行内核）
```

- **领域**：一个可对话的实体（任务 / 项目 / 一次 flow run / 将来的一支股票）。它就是那个 bot。
- **会话**：领域的全部事件序列。它不是第三种实体，就是那一份流。
- **room**：只是「领域 + 它的 bot」的显示名，不该有自己的状态。

## 1. 三条规则（都是可机器判的）

1. **流只有一张**：`events`，append-only。子类型靠 `kind` 前缀（`task.unit.*` / `ask.*` / `delivery.*` / `flow.*`），
   扩展字段进 `data`。**不按 turn / step 拆表** —— 一旦拆表，「这条消息和那一轮谁先」就要跨表比。
2. **聚合一行一个终态**：turn / step 是**聚合表**（一行一个对象、终值是最终态），供检索与展示。
   写进去之后会被反复改的东西（状态推进）属于这一层，不属于事件流。
   ⚠️ **「实体存不存在」与「它的边界要不要投递」是两条独立的轴**（用户 2026-12-10 提醒）：
   turn 有统计类聚合物，不代表这些统计都要进事件表；反过来，它的 `start` / `end` 若真需要被 UI 明显感知，
   投递也没问题 —— **把领域与事件分开看**。
3. **「要不要进事件流」的判据是「需不需要投递到会话」，不是「它是不是临时态」**（用户 2026-12-10 用 job 表打的样：
   job 可以有 8 个状态，只有 3 个需要投递到会话 UI；另外 5 个不妨碍它自己的表里记着）。
   对象自己的状态（投递的 8 个状态、`turn_open` 那一行）留在它自己的表或内存里，不进 `events`。

推论（也是代价）：**「现在在干什么」只能问运行时**（内存 + status 接口），不能靠读库。
换来的是：日志里没有人会去找「它在干吗」，一半复杂度消失。

### 一句话记住：每个概念都有**两本账**

> 一个概念的**数据结构**（业务自己的持久化）与**投递到会话的事件**（会话里要保存和出现的）是两件事。

| | 业务账 | 会话账 |
|---|---|---|
| 在哪 | 它自己的表（`jobs` / `deliveries` / `turn_open` / `task_units`） | `events` + 会话记忆（transcript） |
| 形态 | 可 INSERT / UPDATE / 覆盖、可索引可统计 | append-only，一行一个事实 |
| 变更 | 状态推进就是改一行 | 写进去就不再改 |
| 谁读 | 代码 / 界面查详情 | 人看时间线、模型看上下文、重启恢复 |
| 判据 | 想记什么就记什么 | **只有「会话里需要看见 / 需要恢复」的才进来** |

典型映射：job 表 8 个状态 → 会话里 3 条；`deliveries` 5 个状态 → 会话里只有 `failed` / `cancelled`；
`turn` 的结算 → 只进聚合表（`turn_settlements`），**不进事件流**；账本变化 → 表里记账、不投递（u236）。

**唯一的例外类**：提问（`ask.*`）。因为「提问」本身就是一个会话事件（它只存在于对话里），
它的业务账与会话账重合 —— 所以 asks 表退役、只留事件。**遇到新概念先问两句**：
它自己的账是什么？会话里要看见哪几条？

## 2. 现状差距

<!-- numbers-ok: 一次性盘点 —— 2026-12-10T10:03 对生产 `~/.diy2/diy2.db` 的 `.backup` 副本查询所得 -->
| 项 | 今天 | 目标 |
|---|---|---|
| 房内序号 | 只有 `room_entries.seq`（每房 1..N）；`entity_items.seq` 与 `events.seq` 都是**全局**自增 | `events` 带房内号，一条流一套号 |
| `delivery.*` 事件 | 3256 条，其中 `delivered` 3233 / `failed` 17 / `working` 5 / `queued` 1 | 只投递 `failed` / `cancelled`，其余留在 `deliveries` 表 |
| 临时态在库里 | `deliveries` 表 + `room_status`（0 行）+ `turn_open`（1 行） | `deliveries` 留（它自己的账）、`room_status` 删、`turn_open` 留 |
| UI 日志栏 | 读 `<type>.journal` 事件（task 1125 / workflow 33 / project 4） | 待定（见 §6） |
| turn / step 聚合 | `turn_settlements` 1383 行、`flow_step_runs` 31 行（**0 行 running**） | 已是终态形状，只是没被这样定义 |
| room 的状态 | `room_members` 91 行（全是单成员）、`room_status` 0 行 | 删 `room_members`、删 `room_status` |
| bot 的身份 | `bots` 83 行**全部没有 `entities` 行**；3 个 bot 的 `domain_id` 指向已不存在的 task | 每个 bot 一行身份 + FK，悬空清零 |

## 3. 分六步（每步能单独上线）

### 步 0：补身份硬约束（最小、可逆）

- 给每个 bot 补 `entities` 行（见 §2 表），`bots.id` 加 `REFERENCES entities(id)`（迁移）
- 修 3 个悬空 `domain_id`（软删那个 bot，或指向正确领域）
- **判据**：`SELECT count(*) FROM bots b LEFT JOIN entities e ON e.id=b.id WHERE e.id IS NULL` = 0；
  `SELECT count(*) FROM bots b LEFT JOIN tasks t ON t.id=b.domain_id WHERE b.domain_type='task' AND t.id IS NULL` = 0

### 步 1：事件流加房内序号

- `events` 加 `room_seq`，分配器与 `room_entries` 共用（同事务 `MAX(room_seq)+1`；或 `counters(scope='seq:<domain>')`）
- 回填：按 `(subject, seq)` 顺序给存量编号
- 读端切：`saved.logSeqs` / `hasInContext` 改用它
- **这一条同时解锁 `room_entries` 派生**（storage-convergence 第 1b 步当时因「派生会让房内号后移 → 水位误判」而暂缓）
- **判据**：任取一房 `room_seq` 连续无洞；派生 `roomEntries()` 与表的 `seq` 逐条相等

### 步 2：投递自己的状态留在自己表里，只把「没送到」投递成事件

- `deliveries` 表**保留**（它有自己的状态机，8 个状态想记就记 —— 判据是「要不要投递到会话」，不是「它是不是状态」）
- 只把 `failed` / `cancelled` 投递成事件（人要知道这句话没进会话）；`queued` / `working` / `delivered` 不进 `events`
- 重启恢复**照旧扫表**（表还在，不必改成按会话游标）
- **判据**：① 事件流里 `delivery.*` 只剩 `failed` / `cancelled`；② `deliveries` 表仍能回答「谁还没读到」；
  ③ 杀掉进程再起，未送达的人话 0 条丢失（测试模拟）

### 步 3：临时态出库

- `room_status` 删表，暂停 / 停止进 `BotSession` 的制动（现在是 0 行，零迁移风险）
- `*.journal` 事件停写（UI 那栏读什么见 §6）；存量保留当历史
- `step.start` / `step.end` **不引入**：一步一行终态（`flow_step_runs` 已经是），补 `started_at` / `ended_at` 字段
- **判据**：`rg "'task.journal'|'workflow.journal'|'project.journal'"` 只剩读端与迁移；新产生的 `events` 里没有临时态 kind

### 步 4：room 收敛

- 删 `room_members`，`members()` 改读 `bots.domain_id`
- 房级运行时状态（`order` / `persisted` / `turnOfTool` / `turnSeq` / `gate` / `human`）搬进 `BotSession`；`RoomActor` 退成转发壳（形状不动、测试不动）
- `roomId` → `domainId` 改名（`db.ts` 196 处、`app.ts` 83 处、`entity-chat` 83 处、`flow.ts` 59 处）
- **判据**：`room_members` 表不存在且功能不变；`rg room_members` 为 0

### 步 5：把 turn / step 定义成聚合表

- `turn_settlements` 就是 **turn 表**（一行一轮，已有 start/end 时刻与用量）；只补文档与命名，不新建
- `flow_step_runs` 是 **flow 专属的 step 表**；将来别的领域类型要步骤再拆父（step）+ 子（flow_step）
- **判据（默认不投递，有条件才投）**：
  · 结果可见（耗时 / tokens / 最终状态）→ 读聚合表，不进事件流；
  · **过程要明显感知**（时间线上出现「开始跑第 N 轮」这一类）→ **可以投递**，但只限**边界**（`start` / `end` / 被中断），
    且必须登记进事件 kind 白名单；
  · 中间态（「已经跑到第 3 步」/「正在处理谁」）→ 永远不投递。

## 4. 每步共同的两条护栏

1. **一条 guard 脚本**：`events.event` 只能取白名单里的 kind（新 kind 必须登记）。写在 `scripts/` 下，`./sha.sh check` 带上 —— 没人能悄悄加一个临时态事件。
2. **判据先行**：每步先写「怎么算完」，再动代码；不能机器判的写进文档并说明为什么。

## 5. 不做的事

1. **不按 turn / step 拆事件表**（会退化成跨表比顺序）
2. **不给中间态建事件**（queued / working / 「跑到第几步」）；边界（`start` / `end`）只在 UI 需要明显感知时投，且登记白名单
3. **不动领域 id**（`bot-<domain>` 与领域 id 1:1，改主键的收益抵不上迁移风险）
4. **不合并 `RoomActor` 与 `BotSession`**：收益来自「单 session」，步 4 做完就已拿到
5. **不迁 `entity_items` / `artifacts` / `events` 的键**（它们已经是领域 id，改键没有收益）

## 6. 待拍（两处细节 + 一处节奏）

1. **UI「日志」那一栏**：`*.journal` 停写后，读什么？（改读账本事件 / items / 整栏下线）
2. **投递中间态**：确定全降成内存吗？（若还要在库里有痕迹，就保留 `queued` 单条，不留 `working`）
3. **开工顺序**：建议步 0 → 1 → 2 → 3 → 4 → 5；步 0 与步 4 可以并行（互不依赖）

## 7. 一条自检：这套模型能不能撑住「一支股票一个 bot」

- 建一支股票 = 建一行领域（`stocks` 子表 + `bots` 关联）= 自动具备模型 / 工具 / 记忆 / 制动
- 它的会话 = 它自己的事件流与记忆文件，与别的股票互不相通
- 数量级风险：一个 app 若按标的建行，行数与会话文件 1:1（现在一个实例 69 个文件已约 1.1G）——
  这是 app 的选择，core 只保证「1:1 + 懒加载 + 归档清理」三件能力
