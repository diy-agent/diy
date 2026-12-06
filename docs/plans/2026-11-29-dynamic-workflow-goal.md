# 动态工作流 × goal：对接点判断与改造清单（2026-11-29）

> 状态：**草稿**（只活在这个分支，未进 main）。用户原话：「准备 flow 能力了，研究一下当前
> work / goal / 需求的架构，是否 goal 是工作流的一个好的对接点，以前的 flow 能力可能需要哪些调整，
> 我希望能建立一个随时可以增加去除工作流节点的动态工作流能力。」
>
> 出处（都在本仓）：账本 `pkgs.ts/agent/entity-runtime/src/{db.ts,units.ts,tools/units.ts}`；
> 状态词表 `pkgs.ts/ui/entity-chat/src/components/unitStatus.ts`；flow 内核 `pkgs.ts/flow/src/*`；
> 旧宿主接入 `apps/diy-app/src/main/{workflows/*,core/flow*.ts,services/flow-runner.ts,services/flow-prompt.ts}`；
> 知识 `flow/*.md`、`app/flow.md`、`find/find.md#flow`。

## 0. 结论先说

1. **goal 是好对接点，但对接的是「实例归属」，不是「节点」。** 一个 goal ↔ 一个 flow 实例；
   需求不是节点（下面 §2.2 给判据）。
2. **旧 flow 内核可以整块复用**（它的"不碰存储 / 不渲染 / 不调度"三条边界正好是接入前提）；
   要动的是**三处**：定义要能版本化、状态要能迁移、驱动分层要重接到 diy2 的 turn / ask / job 上。
3. **动态增删节点的真难点不是改图，是 state 与 def 的三个耦合点**：`position` / `done` / `params`。
   这三样不迁移，改图当场炸（§4.3 给出逐条处置）。

## 1. 现状盘点：三层各自是什么、能挂什么

### 1.1 work（任务容器）

`tasks` 表：`status` + `closed_at`（`db.ts:1110-1123`）。语义是**归档**（这条工作还在被跟踪吗），
不是进度 —— `unitStatus.ts:1-17` 专门写了这段判据：「任务容器不在这套里：它只有打开 / 关闭两态」。
所以 work 上**现在没有任何"做到哪一步"的落点**。

### 1.2 goal（顶层 unit）与需求（子 unit）

同一张表 `task_units`（`db.ts:1136-1154`），靠 `parent_id` 分两层，`UNIT_MAX_DEPTH = 1`（`db.ts:204-225`）：

- **goal** = 根：一段独立、可开始 / 完成 / 放弃的成果，可以没有子项；
- **需求** = 子：那个 goal 必须满足的一条条件，有 `accept`（怎么算做完）。

派生量全在 `units.ts::unitBoard`：`ready` = **叶子且 open**，`doing` = 叶子且 doing，容器状态由子派生
（全 done → done）。**没有前置判定、没有依赖边、没有批次** —— 2026-11-25 / 11-27 两次裁掉的正是
「怎么排期」（`units.ts:1-30`、`docs/plans/2026-11-27-two-layer-ledger.md`）。

写入口只有 6 个工具（`tools/units.ts`），事件 `task.unit.added|updated|dropped`；**取消 = 真删**
（title + reason 留在事件里）。旁路归属已有两处：`journal.unit`、`artifacts.unit_id`（空串 = 房间级）。

一句话：**账本回答「要做出什么」，从不回答「现在到哪一步、下一步谁来做」。**

### 1.3 旧 flow（内核 + 旧宿主）

内核 `@diy-agent/flow`（`pkgs.ts/flow/src`）现状要点（逐条都能在代码里核）：

| 事实 | 出处 | 对动态化的含义 |
|---|---|---|
| 单指针 + 折线：`FlowState{position, path, params, done}` | `container.ts:60-120` | 一个实例同一时刻**只有一个节点** |
| `advance` 校验 `unknown-node` / `invalid-entry` / `no-edge` | `container.ts:189-234` | 走位必须走**已声明的边**，不许跳步 |
| 推进即离开终态（`done` 不继承） | `container.ts:252-257` | 「复活」在 API 上是可行的 |
| `createRuntime` 里 `position` 不在 def ⇒ 抛 `unknown-node` | `execute.ts:362-366` | **删掉当前驻留节点 = 运行期炸** |
| 参数闸门：状态 `params` 与本次运行值不一致 ⇒ `invalid-param` | `execute.ts:319-321, 346-363` | **加一个带参数的节点 = 状态必须迁移** |
| `parseFlowState` **不校验边 / 节点存在性**，只校验自洽（`done=true` 需已进入） | `serialize.ts:155-165` | 改 def 后**读回**是安全的，炸在 runtime |
| 组合期静态扫描插件名（`unknown-plugin`） | `execute.ts:373-380` | 改图后必须**立刻**跑一次组合期扫描，别等走到那一步 |
| `defineWorkflow<const N>`：边只能引用节点 id 字面量联合 | `define.ts:64-110` | 编译期护栏；运行时构造要走 `parseWorkflow` |
| 打回 = 同节点再驻留（`Visit.seq` 递增），不新建节点 | `flow/domain.md#bounce-no-node` | 与「需求重开」同构 |
| 内核不碰存储 / 不渲染 / 不调度 | `flow/define.md#boundary` | 这正是接进 diy2 的许可 |

旧宿主（`apps/diy-app`，**diy2 不复用文件，只复用分层**）：

- 定义注册表 `workflows/index.ts`：「**只增不改**」，实例文件里的 `workflowId` 要能长期解析；
- 执行者旁表 `workflows/executors.ts` + `DEV_EXECUTORS`：节点 id → 谁去跑（内核 `NodeDef` 形状封闭，不加字段）；
- 落盘 `core/flow-store.ts`：`instance.json` / `state.json`（唯一权威）/ `path.jsonl`（重建材料，不一致即亮错）/ `events.jsonl`（可删）；
- 驱动环 `services/flow-runner.ts`：按 `FlowView.next.mode` 三分流 `entry / system / actor`，
  **分类顺序 `human` → `system` → `agent`**（「该谁拍板」优先于「守卫可不可观测」），
  打回判据是**末行明文约定**（`结论：通过` / `结论：打回（原因…）`），起轮前先问 busy（`session-busy` 停因）；
- 节点提示装配 `prompts/flow.ts` + `services/flow-prompt.ts`。

`apps/diy2` 目前**一条 flow 引用都没有**（`rg '@diy-agent/flow'` 只命中 `apps/diy-app` 与 `pkgs.ts/vitest.alias.ts`）。

## 2. 对接点判断

### 2.1 为什么是 goal

1. **粒度对**：内核是单指针 —— 一个实例同一时刻只在一个节点。goal 恰好是「一段独立可开始 / 完成 / 放弃的成果」，
   所以「一个 goal 一个实例」天然，而多个 goal 并行 = 多个实例。**挂 task 表达不了并行目标**（一个 task 常有多个 goal）。
2. **完成语义同构**：flow 的 `done` = 结构终端（无 `next` 出边，`flow/domain.md#done-marker`）；
   goal 的完成 = 子需求全 done（`units.ts` 派生）。两边可以单向互推，不需要人维护第二份「做完没有」。
3. **两种判据已经在同一位置**：需求的 `accept`（人可核对的「怎么算做完」）与节点的 `guard`（机器可观测判据）
   是同一个问题的两种形态 —— `accept` 可以直接变成 `prompt:` guard 的正文。
4. **挂载面已经存在**：`artifacts.unit_id` / `journal.unit` 已按 unit 归属；界面已按 goal 分块
   （`UnitBoardView.tsx`、`UnitNeedDetail.tsx`）。

### 2.2 为什么「需求 ≠ 节点」（这是最关键的一条）

需求是**可并行的验收条件**（账本刻意不给前置关系），节点是**单指针上的一个位置**（有序、一次一个）。
硬把每条需求做成节点，等于把 11-25 / 11-27 两次裁掉的「先做哪个、一次做几条」又请回来，
而且会逼出「一条需求一个节点、节点一多图上没法看」。

正解：**节点 = 阶段（phase），阶段里可以并行挑需求。** 映射是
`position → 当前阶段 → 该阶段允许做的需求集合`，而不是 `节点 ↔ 需求`。

### 2.3 为什么不是别的点

| 候选 | 为什么不行 |
|---|---|
| `tasks`（work） | 单指针 ⇒ 一个任务只得一条流程；且 task 的 open/closed 是归档语义，与 flow 的 `done` 打架（`unitStatus.ts:9-14`） |
| 需求（叶子） | 太细：每条一个实例 = N 份 state；需求之间没有边，画不出图 |
| `room` | room 只发号、不跑东西（`docs/plans/2026-11-27-room-boundary.md` §3） |
| 另建 `work_flows` 表挂 task | 账本已有 goal 的树 + 产物 + journal 归属；再起一份 = 两份真源 |

### 2.4 由此定下的三条不变量

1. **真源唯一**：节点位置的唯一真源是 flow `state`；`unit.status` 仍由执行者改，
   **界面上的"阶段"是派生展示，不写回**。
2. **单向派生**：`阶段 = f(position)`、`goal 完成度 = f(子需求)`；谁都不许反着写另一个。
3. **并行靠多实例，不靠多指针**：要同时推进两件事，就开两个 goal（两个实例）。

## 3. 旧 flow 能力差距清单

### 3.1 原样复用（不动）

- `container.ts`（`advance` / `FlowState` / 折线）、`serialize.ts`、`project.ts`（审计侧重放）；
- `eval.ts` / `registry.ts` / `plugins.ts`（五槽）/ `params.ts`：guard 求值、插件注册、参数层原样用；
- 驱动分流的**语义**：`human → system → agent` 顺序、末行明文判据、起轮前问 busy；
- 「打回不新建节点」与「终态由结构判定」两条领域立场。

### 3.2 必须调整（动态化的硬前置）

| # | 现状 | 为什么必须改 | 改成什么 |
|---|---|---|---|
| D1 | 定义是编译期 `const` + 注册表**只增不改** | 动态增删节点 ⇒ 同一 `workflowId` 会有多个定义版本 | 定义**版本化**：`{goalId, version, nodes, edges, retired[]}`，append-only；`state` 旁记 `defVersion` |
| D2 | `createRuntime` 遇 `position` 不在 def ⇒ `unknown-node` | 删 / 短路掉当前驻留节点会当场炸 | 新增 `migrate(def, state)`：退役节点按 `retired[id].next` 重定位，追加一条 `kind:'next'` 的 Visit（`ref.migratedFrom` 留痕） |
| D3 | `done` 是结构推理的结果 | 给已 `done` 的实例加节点 ⇒ 它该不该继续 | 只在**显式 `reopen`** 时清 `done`（`advance` 的"推进即离开终态"已经给了实现路径），绝不隐式复活 |
| D4 | 参数闸门（状态值 ≠ 本次值 ⇒ 拒） | 新节点带 `params` 声明 ⇒ 合并缺省后 `state.params` 变了 ⇒ `invalid-param` | 加带参数节点时把新缺省并入 `state.params`（一次性、留迁移记录）；否则**拒绝**这次改图 |
| D5 | 组合期扫描在 `createRuntime` 里 | 动态改图容易写进不存在的 `pred:` 名，等走到那步才炸 | **写入前**先跑一次组合期校验（`resolve` 全部 `guard`/`action`/`notify` 名 + 入口唯一 + 无悬空边 + 无不可达节点） |
| D6 | 内核不查环 | 手工增删边很容易造出环 / 死路 | 校验层补：环检测 + 每个节点至少一条出边（除非声明为终端） |
| D7 | 旧宿主 `flow-store` 四文件 + 对账 | diy2 有 db，且 `path.jsonl` 的"重建必须同形"对动态 def 是**必然失败**（老 path 用旧 def 重建） | `state` 单一权威落库；重建材料按 `defVersion` 分段（或直接放弃对账，只保留审计事件） |
| D8 | 节点提示靠 `prompts/flow.ts` 模版 | diy2 的提示装配走 system 上下文（units 节） | 改成 **`flow` 节**：只在有活跃实例时出现，含当前阶段 / 本节点 hint / 允许的需求 / 上一次打回原因 |

### 3.3 新增（diy2 侧缺的）

- **实例存储与 API**：`flow_instances`（goalId 主键、defVersion、state JSON、updated_at）+ 推进接口；
- **定义编辑入口**：`add-node` / `remove-node` / `retarget` 三个操作 + 校验 + `flow.def.changed` 事件；
- **推进触发三件套**：`system` 节点 → job（跑 pred/action）；`agent` 节点 → turn 结束时按末行约定 `declare`；
  `human` 节点 → `ask` 卡片（这是 diy2 已有、旧宿主没有的）；**waiting 状态由 position 的 actor 派生**；
- **界面**：goal 详情里的**阶段条**（不是另开一张泳道大图）+ 折线折叠；
- **打回与讨论**：`bounce` 的 `reason` 落 journal（kind=review, unit=该 goal），不另造线程存储。

## 4. 动态编排机制设计

### 4.1 定义与实例分离，定义只追加

```
flow_defs(goal_id, version, nodes, edges, retired, created_at)   -- append-only
flow_states(goal_id, def_version, position, path, params, done)   -- 单一权威
```

- 改图 = 写入一个新 version（`version = max+1`），旧 version 保留 —— 老 `path` 要用旧 def 解释；
- `retired[id] = { next: id | null, reason }`：**退役不真删**，这样折线里的历史节点永远可解释。

### 4.2 三种操作与语义

| 操作 | 做法 | 允许条件 |
|---|---|---|
| `add-node` | 声明 `after: X` + `to: Y` ⇒ 生成 `X→新→Y`，抹掉 `X→Y`；或声明 `before / after` 两端 | 新节点不在退役表；名字不与已有冲突 |
| `remove-node` | **短路**：把 `in → 该节点 → out` 改成 `in → out`；多入多出必须显式给配对 | 该节点**从未被折线驻留**才可真删；驻留过 ⇒ 只能 `retire` |
| `retarget` | 只换一条边的 `to`（最安全，优先推荐） | 改完仍满足 §4.3 校验 |

禁止清单（写成断言）：改 `entry` 指向已被进入过的图；删 / 改已被驻留节点的 `guard` 与 `hint`（历史无法解释）；
让某个节点失去全部出入边（除非显式 `terminal`）。

### 4.3 三个耦合点必须一起迁移（这是"随时增删"的真正成本）

改完图之后，`state` 要过一遍迁移；**任一条不过就拒绝这次改图**（不做半截）：

1. **position** —— 落在退役节点上：按 `retired.next` 重定位（无人可去 ⇒ 拒绝改图，先改 `position`）；
2. **done** —— 若 `done === true` 且新图把它接回了有出边的路径：需要显式 `reopen`（附录事件），否则拒绝；
3. **params** —— 新节点声明了 `params`：把缺省并入 `state.params`（记 `migrated:[node]`），
   已有值冲突（同名不同值）⇒ 拒绝。

### 4.4 执行中的节点怎么办

- **正在跑的 turn 不打断**：本轮结论按**发起时**的 def 解释；落盘时若 `position` 已退役，走 4.3 重定位；
- 默认策略（保守）：**只允许在"当前节点之后"改图**，即不许动已驻留节点 —— 与"驻留过不可真删"同一条判据；
- 要动当前节点，必须显式 `--force-position`，并在事件里记「人工重定位」+ 原因（agent 不许自己走这条）。

### 4.5 时机与并发

- 改图与推进共用**同一把 per-goal 串行锁**（推进读 `defVersion`，改图写新版本 ⇒ 不会推进到半张图）；
- 每次改图写一条事件（who / 改了什么 / 校验结果 / 迁移内容），UI 上可查；
- **不做自动改图**：模型可以「提议」（`add-node` 记为待办），生效必须是一次显式工具调用 ——
  账本的教训很清楚：靠模型自愿维护的结构，最后都是 0 条（`two-layer-ledger.md` §一）。

## 5. 分阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| 1 只读挂载 | 内置一条 dev 流（clarify → design → implement → review → ci → approve → merge），goal ↔ 实例 1:1，三分流跑通 | 一个 goal 上能看到当前阶段，agent 节点真起 turn、human 节点真发 ask、system 节点真跑 job |
| 2 结构化编辑 | `add/remove/retarget` + §4.3 迁移 + §3.2 D5/D6 校验 | 在 running 实例上插一个节点、删一个未驻留节点，两次都推进得下去且折线可解释 |
| 3 模板与反推 | goal 复用流程模板；从已有账本反推阶段（把需求按先后成组） | 新 goal 一键套模板；反推结果能被人改 |

## 6. 不做 / 待定

- **不做多指针 / 并行分支**：内核立场是单指针；要并行 = 多实例。改它等于换内核。
- **不把 position 写进 `task_units`**：两处状态必然打架（`2026-11-27-room-boundary.md` 的教训）。
- 待定（要人裁）：见本轮提问 —— ① 增删节点的生效边界（能否动当前节点）；② 需求与阶段的对应关系
  （阶段内自由挑 / 还是阶段声明覆盖哪几条需求）；③ 定义编辑的发起者（只许人 / 人 + agent 提议）。

## 7. 一句话给实现者

先做 §1 的挂载（一个 goal 一个实例、三件套触发），**别急着做改图** —— 改图的成本全在 §4.3 那条迁移路径上，
而那条路径要等阶段 1 跑通、真有人想改图时才收得住。
