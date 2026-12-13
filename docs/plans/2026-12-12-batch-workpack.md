# 批次（当前工作包）与需求项精简 —— 方案

> 状态：定稿
> 2026-12-12 · 档位：**定稿**（2026-12-12 用户拍板「批次是容器」后按此实现）
> 分支：`unit-batch`（接续 u1~u4：`task_units.batch` 标签 + 按批分组 + `units.acceptBatch`）
> 进度：P1（表 + 仓储）／P2（`unit_batch` 工具 + 上下文两段）／P3（批次卡）／P4（旧列退役）**已全部实现**；
> 剩「下一版删 `task_units.plan / accept / todos` 三列」属将来的迁移，不在本分支。
> 用户原话：「批次这个能力按我们讨论的批次独立的总的自己的字段的形式和需求项精简到什么程度这件事思考清楚给一个完整的方案」

## 0. 一句话

批次从「标签」升级成**独立实体：当前工作包** —— 它自己带 `plan / todos / accept / worktree`，同一任务只存在一个；需求项（unit）砍到四格，只回答「要什么」。

## 1. 为什么要改（现状的毛病）

现状（`unit-batch` 分支 u1~u4 之后）：

- `task_units.batch` 只是 `TEXT` 标签；`plan / accept / todos` 仍挂在**每条 unit** 上。
- 于是**批级内容只能塞进某一条**。真实病例（本任务）：
  - 「基座不认识插件」= 整批不变量，被写进 #68；
  - 「同进程 React / 隔离只落在服务上」= 整批形态决策，被写进 #69；
  - 「#67 → #68 → #69 → #70」= 整批顺序，无处可写，只能散在正文里。
  改一次要改三处，迟早漂；模型每轮还要把 `plan / todos` 读两遍（同一句在多条里）。
- 标签一旦被用来**预分类**（曾经给 28 条贴 9 个批），就变成一张会烂的目录：没开工的批永远 pending，条目还会被搬来搬去。用户 2026-12-12 定：**只保留「当前在做的那一批」**，不给未来排期。

## 2. 模型（两层，不造层级）

```
task_batches                                   -- 新表：当前工作包
  id             TEXT    '1' / '2' …          递增数字，界面显示「批 1」
  task_id        TEXT
  title          TEXT    这批的一句话
  requirements   JSON    ["u93","u94"]        有序 = 做的顺序
  plan           TEXT    这几条怎么做（整批一份）
  todos          JSON    整批统一的勾
  accept         TEXT    统一验收场景（一次把这几条都验掉的那段操作）
  invariant      TEXT    跨条硬约束（可空）
  git            JSON    { worktree, branch, pr }（可空，边做边填）
  status         TEXT    'active' | 'closed'
  created_at / closed_at
```

```
task_units                                     -- 精简后
  number / requirement / status / review_notes / source_message_id / seq / created_at / updated_at
```

### 规则（这几条是这套模型的地基）

1. **同一任务最多一条 `active`**：`CREATE UNIQUE INDEX … ON task_batches(task_id) WHERE status='active'`。
2. **引用是单向的**：批次持有 `requirements`，unit 不存 `batch`（不搞双向，没有第二处真相）。踢出 = 从 `requirements` 移走。
3. **unit 不升级成容器**：2026-12-09 已裁「账本只有一级、不造层级」不变。批次不是父节点，它是「这几条 + 一份做法」。
4. **「现在在做啥」= 当前批次 + 焦点（做什么）**：焦点仍只有一条，必须是 `requirements` 里的一条（或池子里没进批的一条）。
5. **收批**：把 `requirements` 里「bot 勾完、人未验收」的一次收掉；`requirements` 全 closed → 批次 `status='closed'`，界面提示挑下一批。
6. **踢出**：从 `requirements` 移走 + 一句 reason（进 journal），整批照常交付。
7. **不做**：多批并行、排队、status 机（planning/queued 全不要）、预分类、批内再嵌套。

## 3. 需求项精简到什么程度（逐字段判）

| 字段 | 处置 | 理由 |
|---|---|---|
| `requirement` | **留** | 唯一的名字，也是唯一一句「要什么」 |
| `status` | **留** | open / closed；关闭权在人 |
| `owner` | **删（2026-12-13）** | 用户：「owner 暂时删掉，目前不用」—— 工具 / 派生量 / 卡片都不再用；列留着待下一版重新设计 |
| `review_notes` | **留** | 人给的批注属于这一条，收掉/退也是按条 |
| `source_message_id` | **留** | 追溯「这句话是谁说的」 |
| `plan` | **上提到批次** | 一条的 plan 与同一批其他条强耦合；只有批次里那份是有效的 |
| `accept` | **上提到批次** | 验收是「一次验完这几条」的那段操作，天然是批级的 |
| `todos` | **上提到批次** | 用户 2026-12-12：「todo 也是统一的」 |
| `batch` | **删列** | 批次持有 `requirements`，unit 不再存标签 |

**一句话定义**：一条 unit = **一句能被验收的需求** + 谁在做 + 人的批注。
反例（写错格子）：`requirement` 出现第二个句号或编号列表 → 该拆成两条，或「怎么做」该进批次的 `plan`。

**池子里的条目只有 `requirement`**：没被挑进当前批次前，它不写 plan、不写 todo —— 禁止为还没做的事写计划。

## 4. 迁移（`unit-batch-v2`）

- 建 `task_batches` + 唯一索引（上面第 1 条）。
- **不自动合成批次**：老数据里同一 `batch` 标签的几条**不**自动拼成一条批次 —— 合成规则一定会猜错（谁的 plan 当批级的？todos 怎么并？）。改成：只把老 `plan / accept / todos` 原样留在表里，标 `deprecated`，代码不再读；旧内容仍可从 `units.raw`（「源码」开关）或直接查库导出，供人手动挑成一批。
- 删 `task_units.batch`（SQLite 支持 `ALTER TABLE … DROP COLUMN`）；同一迁移里删掉 `plan/accept/todos` 三列**或**保留但代码不读 —— 建议**保留一版**（降风险），下一版再删。
  - **已按「保留一版」做**：三列 + `batch` 标签列都还在库里，标 `@deprecated`；`unitBoard` / 工具面 / 上下文都不再读，
    `saveUnit` 也不再写新值。
  - **旧内容怎么导出**：`units.raw`（账本「源码」开关）给的整行 JSON 就是它 —— 不另造 CLI。
    要看全任务的旧 plan/todos：`sqlite3 <home>/diy2.db "select id, number, plan, todos from task_units where task_id='<task>' and plan != ''"`。
- 迁移要能重跑（幂等），并在 `check` 里加一条「库里没有 active 多于一条的任务」。

## 5. 读写口

| 面 | 形状 |
|---|---|
| RPC | `units.batch.list` / `.get` / `.open` / `.update` / `.addMembers` / `.removeMembers` / `.accept` / `.close` |
| 工具 | **一个新工具** `unit_batch({ action: 'open'\|'update'\|'add'\|'kick'\|'accept'\|'close', … })`，不要散成六个工具 |
| 上下文 | `units.text` 分两段：`## 当前批次`（title / plan / todos / accept / requirements 进度）+ `## 待选池`（一行一条） |
| 提示词纪律 | 「批级的做法只写在批次里；unit 只写 requirement」写进账本那段的说明 |
| CLI | `diy2 unit batch show\|open\|add\|kick\|accept`（人要能不开 UI 就看这批） |

## 6. 界面

- 账本顶部一张**批次卡**：title、进度（`M 条 · 已完成 x · 待验收 y`）、可展开的 `plan / todos / accept / invariant`、`worktree / 分支 / PR`、两枚动作「收批」「踢出」（踢出在成员行上）。
- 下面 = **待选池**（沿用现有列表）。
- **删掉**现在的「按批分组」：只有一个当前批次，分组没有意义了。
- 1280 与窄容器各验一次，无横向溢出、console 零错误（DESIGN.md 的硬规则）。

## 7. 分期与验收

| 期 | 做什么 | 验收 |
|---|---|---|
| P1 数据层 | 新表 + 唯一索引 + 幂等迁移 + 仓储层读写 | 迁移可重跑；插两条 active 被拒；老数据 plan/todos 仍可导出 |
| P2 读写口 | RPC + `unit_batch` 工具 + `units.text` 两段 + 提示词纪律 | 真机：开一批 → 上下文里出现「当前批次」且 **unit 的 plan/todos 不再出现**；kick 后那条回池 |
| P3 UI | 批次卡 + 收批 + 踢出 + 删按批分组 | 1280/窄容器各一次；收批后批次消失并提示挑下一批 |
| P4 清理 | 旧 `plan/accept/todos` 标 deprecated、导出命令、文档转定稿 | `check all` 绿；文档里没有「批级内容散在条目里」的说法 |

## 7.5 2026-12-13 后续裁定（本分支已实现）

用户看过 lab 之后又收了几刀，方向一个字：**账本只剩「要什么」+ 当前批次**。

| 收的什么 | 现在是什么 | 落在哪 |
|---|---|---|
| `owner`（谁在做） | 暂时删掉，目前不用：工具 / 派生量 / 卡片都不再出现（列留着不迁） | `UnitRecord.owner` 标 deprecated；`unit_add` / `unit_update` / `unit_get` 去掉 owner |
| 单条需求的「聚焦」 | **退役**：`tasks.focus_unit` 删列、`unit_focus` 工具删掉；工作范围 = 当前批，批内 todo 的勾表达在做什么 | 迁移 104 `drop-task-focus`；`unitBoard()` 不再收 focus |
| 账本变更档案 | **退役**：`unit_events` 删表、`unit_history` 工具删掉、条目详情的「源码 / 决策 / 日志」块删掉；`unit_drop` 的原因改记 journal | 迁移 105 `drop-unit-events` |
| 产物自动归属 | 不再猜「这一轮在做哪条」：自动识别的地址按**任务级**记（`unit_id = ''`）；要挂到条目上用 `work_artifact` | `db.appendItem` |
| 人的意见 | 只在**批次**上说（对整批），条目上不再有「退回」入口 | 待实现（u9）：`task_batches.review_notes` |
| 批次卡 | 层次（标题 / 进度 / 成员 / 做法 / 勾 / 验收 / 不变量 / git）+ 人可直接「收批 / 放弃」与「看 / 改 git 现场」 | 待实现（u7） |

## 8. 明说不做

- 多批次并行 / 排队 / 优先级 / 甘特 —— 只保留「现在这一批」。
- unit 嵌套（不造层级）、批次当父节点。
- 池子排序、自动分类、按领域打标签。
- 把批次的 plan 再拆成「阶段」—— 那是任务/工作流的事。

## 附：本方案要回答的两个具体疑问

1. **「一条 unit 能不能属于两个批次？」** —— 不能。引用是单向的（批次持有 requirements），天然一夫一妻；真要同时进两批，说明它该拆成两条需求。
2. **「批次完了历史去哪？」** —— 不建「批次历史」新东西：`status='closed'` 的行留在库里，界面只在需要时（例如任务详情）列出已关批次；日常不在账本主视图出现。
