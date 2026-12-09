# workitem 形状：六字段、与工作流同构（2026-12-07）

> 状态：**草稿**（本分支，未进 main）。口径来自本仓代码与生产库实测，每条关键数字都给了可复核的 SQL。
> 账本对应：#193（目标）+ #194 ~ #199（六条需求）。
>
> **数字时刻**：文中所有库表数字均来自 `~/.diy2/diy2.db` 在生产库上的只读查询，时刻 **2026-12-07 20:30 前后**
> （表 `task_units` / `flow_runs` / `bots`；查询语句均列在 §5，可当场重跑 —— 库是活的，数字会变）。

## 0. 一句话

把 `task_units`（账本）从「目标 → 需求两层树」改成 **workitem 一个形状**：

```
ID · 需求 · 计划 · 状态 · 验收 · owner
```

工作流那边**已经是这个形状**（`flow_runs`），所以这不是新设计，是**让账本向工作流对齐**，从而可以逐步替代工作流的工作单元。

## 1. 为什么要改（三条实测）

### 1.1 树是浪费：63.4% 的目标只有一层

```sql
-- 一个目标下有几个需求
SELECT CASE cnt WHEN 0 THEN '0' WHEN 1 THEN '1' WHEN 2 THEN '2' WHEN 3 THEN '3'
       WHEN 4 THEN '4' WHEN 5 THEN '5' ELSE '6+' END b, COUNT(*)
FROM (SELECT u.task_id||'/'||u.id AS k, COUNT(c.id) cnt
      FROM task_units u LEFT JOIN task_units c
        ON c.task_id=u.task_id AND c.parent_id=u.id
      WHERE coalesce(u.parent_id,'')='' GROUP BY k) GROUP BY b ORDER BY b;
```

| 需求数 | 目标个数 |
|---|---|
| **0 条** | **230**（63.4%） |
| 1 条 | 13 |
| 2~4 条 | 96 |
| 5 条以上 | 15 |

画成树，六成是单节点。用户原话：「**左侧列出一个列表的工作卡片，不要树了信息密度太高，反而失去了意义，我已经很久没看 goal 树了**」。

### 1.2 验收是两处真源，而且账本那份连「勾」都没有

| 层 | 数量 | 有 `accept` |
|---|---|---|
| 目标 | 363 | **225（62%）** |
| 需求 | 441 | **431（97.7%）** |

62% 的目标**既自带 `accept`、又没有任何子需求** —— 「目标」和「需求」已经退化成了同一种东西。

而工作流那边 `FlowAcceptanceItem { id, text, botDone, humanDone, note }` 有**两个独立的勾**：bot 勾「我做完了」、人勾「我验收了」。账本的 `accept` 只是一段字符串，**一个勾都没有** —— 所以「怎么算做完」在账本里其实没有落地，只记了文字。

### 1.3 bot 把需求当记事本

用户诊断（原话）：「对当前 bot 好像把需求当成记事本，啥都写，**可能是没有给 bot 专门的自己做计划、做工作步骤的字段**导致」。

**代码层面确认了这条诊断**。`pkgs.ts/agent/entity-runtime/src/units-remind.ts:102` 的 `LEDGER_SHAPE` 全文：

> **账本只有两层：目标（顶层）→ 需求（挂在目标下）**……
> **执行步骤不进账本**：改哪个文件 / 跑什么命令 / 先做哪步是你自己的事，只进 journal 与工具记录。

「方案」这个词**一次都没出现**，也没说该放哪。于是 `unit_add` 的 `body` 描述（「这条需求要解决什么」）事实上成了 plan 的垃圾桶 —— 实测 `body` 最长 1500+ 字，其中 9 条带 `##` 标题 / 编号列表。

**结论：不是 bot 坏，是没给它位置。**

### 1.4 id 跨任务撞车 77 次

```sql
SELECT COUNT(*) FROM (SELECT id FROM task_units GROUP BY id HAVING COUNT(*)>1);  -- 77
SELECT COUNT(*) FROM (SELECT task_id, number FROM task_units
                      GROUP BY task_id, number HAVING COUNT(*)>1);              -- 0
```

<!-- numbers-ok: 统计时刻 2026-12-07 20:30，查询语句见 §5；库是活的，重跑即可复核 -->
`number` 房间内已唯一（1..192，804 行）。但 `id`（`u1` / `u191`）**实际就是 number**，跨 77 个任务撞车 —— 一旦跨房间引用 / 写进配置里观测就会指向错的那条。

## 2. 定的形状

```yaml
# ── 一个 workitem ───────────────────────────────
- id: 46-u194                    # 全局唯一（见 §3.1）
  number: 194                    # 房间内短号，给人看
  需求: 消息带得出房间归属        # title
  计划: 走 userEnvelope 三段      # plan（新字段，见 u196）
  状态: doing                    # open / doing / done / dropped
  验收:                          # checks（新形状，见 u195）
    - { text: 从 transcript 任取一条读得到 room id, botDone: true,  humanDone: false, note: "" }
    - { text: 不靠「当前房间」去猜,              botDone: false, humanDone: false, note: "" }
  owner: 46                      # 认领它的房间（单个，可空 = 待认领）
```

### 2.1 `id` 与 `number` 的分工（照 `worktrees` 的样子）

`worktrees` 的范例：

```yaml
worktrees:
  self: 46                          # 当前房间，直接算出来的
  list:
    - { name: 46-envelope-port, room: 46, title: workflow, ago: "24 分钟前" }
```

- `name`（`46-envelope-port`）**全局可认** —— 因为它自带房间号
- `room`（`46`）是给过滤用的冗余

workitem 照办：`id = <房间号>-<number>`（如 `46-u194`），全局唯一且人可认；`number` 保留房间内短号，界面显示成 `#194`。

> **不需要 `current` 字段**。`worktrees.self` 是从「当前房间身份」算出来的，不是存在表里的指针 —— 账本同理：`owner === 当前房间` 就是「我的」。多房间并行时（46 在做 u194、59 在做 u59）一个全局 `current` 必然打架。

### 2.2 `owner` 是认领，不是执行记录

用户原话：「这个列表可能被当前会话认领，也可能被其他工作流认领，所以每个工作有所属 owner」。

- `owner` = 谁认领的（**一个**，可空）
- 认领即**独占**：一条 workitem 同时只有一个执行者
- 并行工作流的工作**仍在任务列表里列出**，点击跳转到对应工作流 room

### 2.3 工作流 room 不需要额外包装一层（已核实）

`flow_runs` 现有字段逐条对上六字段：

| workitem | `flow_runs` | |
|---|---|---|
| ID | `id`（`fl-xxx`） | ✓ |
| 需求 | `title` + `doc` | ✓ |
| 计划 | `stages` | ✓ |
| 状态 | `status` + `current_stage` | ✓ |
| 验收 | `acceptance` | ✓ **同一形状** |
| owner | `owner_type` + `owner_id` | ✓ |
| —— | `room_id` | workflow room 1:1，与 owner 冗余 |

**所以答案是：不用包装。** 但它现在是账本的第二份真源 —— 见 §2.4。

### 2.4 `flow_runs` 去掉需求副本

改完后，验收**只长在 workitem 上**，run 只是某一次尝试：

```yaml
flow_run:
  id: fl-01a25065
  workitem: 46-u194        # ← 只指向
  stages: [...]            # ← 执行专属
  current_stage: 实现
  history: [...]
  # 删掉 title / doc / acceptance 三列（都是 workitem 的副本）
```

「同一条需求重跑两次写两遍验收」自然消失（账本 #177 + #179）。

## 3. 分期（每期独立可验收、独立可回滚）

### 一期：形状（低风险，纯字段）

| 做什么 | 对应 |
|---|---|
| `accept`（字符串）→ `checks`（数组，`{text, botDone, humanDone, note}`） | u195 |
| 新增 `plan` 字段；`LEDGER_SHAPE` 补「计划」的定义与位置 | u196 |
| `id` 改全局唯一（`<房间号>-u<number>` 或 ULID） | u194 |

**迁移**：`accept` 字符串可以机械转成 `checks: [{ text: <原文>, botDone: false, humanDone: false }]`。存量 656 条有值的不会丢。

**风险最低**：不动 `flow_runs`、不动 UI 结构、不动执行链。

> `FlowAcceptanceItem` 这个名字用户明确说不行，要**简单名字**。候选：`checks` / `accept` / `条件`。**待定，实现前先定名。**

### 二期：界面（用户感知最强）

| 做什么 | 对应 |
|---|---|
| 左栏 goal 树 → workitem 卡片列表 | u197 |

卡片密度反映真实粒度：230 个是一条线的扁卡，15 个需要展开。

三种视觉状态（因为「焦点唯一」与「可被别处认领」并存）：

- **我的焦点**（当前正在做）
- **我的**（我认领但非焦点）
- **别人的**（别处认领，只读）

### 三期：bot 的执行模型（改动最深）

| 做什么 | 对应 |
|---|---|
| 一 room 一 bot：`bots: Record<stage, botId>` → `botId: string` | u198 |

实测：`flow-stage` bot **34 个**，单个 run（`fl-01a24a62`，6 阶段）占 6 个。改后 34 → 约 6。

但省 bot 是次要的。真正的病：

- **每 bot 一个 session**（`session-journal.ts:183` 按 botId 建路径）→ 6 个节点 = 6 份各自压缩的上下文，**彼此不知道对方干了什么**。`fl-01a24bb7` 就是现场：只有 `dev` 一个 session，其余节点的 bot 从未启动却占着 profile
- **turn 是房间级、bot 是节点级**（u140 的真 bug）：review 复用了 dev 的 turn 身份，于是开了轮次却一次没发请求

改后粒度对齐：bot = 房间的执行者，节点只是它按不同要求做事（`FlowStage.instruction` 已在）。

**「显式创建独立节点 bot」保留**，但要有判据 —— 独立 bot = 独立 session = 它不知道前面节点干了什么，这是有意的代价（如 PR 阶段要「不带偏见地重看」），不是逃避长上下文的手段。

### 四期：去副本（风险最高）

| 做什么 | 对应 |
|---|---|
| `flow_runs` 删 `title` / `doc` / `acceptance`，只留 `workitem` 指针 | u199 |

要动生产库 804 行 + 6 条 run。**必须在一、二、三期稳定后再做**，否则三处同时变会分不清是谁引入的。

## 4. 四个待裁项（实现前要人定）

| # | 问题 | 候选 |
|---|---|---|
| A | `checks` 叫什么 | `checks` / `accept` / `条件` |
| B | `plan` 是字段还是独立 workitem | 字段（一条需求一个方案，换方案=覆盖）/ 独立 kind（能保留「为什么换方案」，但多一层） |
| C | `owner` 独占还是可多 run | 独占（现在有 `stages` 并行，但一条 workitem 一个执行者）/ 允许多 run 并挂 |
| D | `id` 格式 | `<房间号>-u<number>`（人可读，靠 owner 算）/ ULID（机器友好，不可读） |

> **2026-12-09 更新（人已拍）**：A = `checks`；B = **字段**（且原 `body` 并入 `plan`，六字段收成五个）；「目标层」= **彻底平铺、取消**（不做分组标签）—— 形状与迁移口径见 `docs/plans/2026-12-09-workitem-card.md`。C、D 仍待定。

## 5. 复核方法

```bash
# ① 树是浪费
sqlite3 ~/.diy2/diy2.db "SELECT CASE cnt WHEN 0 THEN '0' ELSE '1+' END b, COUNT(*) FROM (SELECT u.task_id||'/'||u.id AS k, COUNT(c.id) cnt FROM task_units u LEFT JOIN task_units c ON c.task_id=u.task_id AND c.parent_id=u.id WHERE coalesce(u.parent_id,'')='' GROUP BY k) GROUP BY b"

# ② id 撞车、number 不撞
sqlite3 ~/.diy2/diy2.db "SELECT COUNT(*) FROM (SELECT id FROM task_units GROUP BY id HAVING COUNT(*)>1)"
sqlite3 ~/.diy2/diy2.db "SELECT COUNT(*) FROM (SELECT task_id, number FROM task_units GROUP BY task_id, number HAVING COUNT(*)>1)"

# ③ 没给 bot 写计划的位置
rg -n "LEDGER_SHAPE" -A 8 pkgs.ts/agent/entity-runtime/src/units-remind.ts   # → 全文无「计划」「方案」

# ④ 每节点一个 bot
sqlite3 ~/.diy2/diy2.db "SELECT COUNT(*) FROM bots WHERE domain_type='flow-stage'"

# ⑤ flow_runs 已是六字段的形状（只差指针）
sqlite3 ~/.diy2/diy2.db "PRAGMA table_info(flow_runs)"
```
