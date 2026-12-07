# workitem 能不能替代 goal：对四个设想的逐条回答（2026-12-06）

> 状态：草稿（本分支，未进 main）。口径全部来自本仓代码与生产库实测，每条都给了可复核的位置。
> 起因：用户的四个设想 —— ① workitem 的内核是「需求 + 验收」，和 goal 很像；② 普通会话任务能否直接建 workitem；③ 日常对话是否就在「当前 workitem」上工作；④ workitem 能否跨 workflow / 日常对话是不是「手动挡工作流」。

## 0. 先纠正一处关键前提：workitem 在代码里已经不存在了

这个问题问的是「替代」，而**被替代的一方（workitem × 节点矩阵）已经在 2026-12-04 被删干净了**。
现在叫「工作项」的东西只剩三处残迹，且没有一处能承载语义：

| 残迹 | 位置 | 实际情况 |
|---|---|---|
| 表 | `workflow_runs` / `step_runs` / `workflow_templates` | 迁移 051「清掉旧工作流表」已 **DROP**。生产库 `sqlite_master` 里查不到，只剩 `flow_runs` / `flow_step_runs` |
| 字段 | `flow_runs` 没有 items / work_set 列 | 现行列 = `id title template_id stages current_stage status doc acceptance history room_id bots round created_at updated_at reason gear owner_type owner_id spec_version` |
| 代码 | `apps/diy2/server/workflow-state.ts`（245 行，含 `WorkItemLike` / `covers` / `snapshotOf`） | **全仓无人 import**（`rg workflow-state` 只命中它自己和一份文档的计划）。删旧引擎时漏下的死文件 |

`flow_step_runs` 也没有 `unit_id` 列（`id run_id stage status output input created_at updated_at finished_at`）
—— 也就是说**「一个工作项 × 一个节点」这个二维矩阵在现行数据模型里没有任何落点**。

同时 `start_workflow` 工具的 `items`（工作项分解、带 `covers`）参数还在，但宿主**收到就丢**：
`apps/diy2/server/app.ts` 的 `startWorkflow` 只把 `objective + requirements` 合成 `doc`、把每条需求变成一条
`acceptance`，注释原文是「items（工作项分解）在新模型里没有位置，忽略」。

> 结论先行：这个问题的答案不是「能 / 不能」，而是**问题本身已经过期**。现行模型的下界比 workitem 更窄
> —— 一个 run 只有一个执行单元。**所谓「workitem 是否有用」，实际要问的是「是否该把多工作项模型请回来」。**

## 1. 现行模型是什么（三条实测事实）

### 1.1 workflow 侧：一个 run = 一个单元 + 一条阶段序列

- `flow_runs` 一行就是一次运行；`flow_step_runs` 的 `stage` 是**阶段**（dev / review / verify…），不是节点 × 单元。
- `documented`（`apps/diy2/server/flow.ts` 头注）：**没有拆合**，阶段之间不并行，`一个 run 一个单元`。
- 需求只有**一份扁平清单**：`doc`（markdown 正文）+ `acceptance`（`{id, text, botDone, humanDone, note}[]`）。
  没有 `objective` 字段、没有 `requirements[].id`、没有 `covers` —— 那些都在 050 那一版模型里，随后被简化掉。

### 1.2 账本侧：goal / 需求两层**还完整活着**，而且用得很实

`task_units` 两列结构仍在（`UNIT_MAX_DEPTH = 1`，根 = 目标、子 = 需求，需求必带 `accept`）。生产库实测：
根 358 条 / 子 427 条，其中子有 `accept` 的 417 条（**97.7%**）。这不是没人用的表。

### 1.3 两边**零耦合**

`apps/diy2/server/flow.ts` 里 `unit` 一词零命中 —— 工作流引擎完全不读也不写 `task_units`。
唯一的桥是 `journal.unit`（events 表里 `event='task.journal'` 且 `data.unit` 非空）：
905 条 journal 事件里 230 条挂了 unit（25.4%）。产物侧 `artifacts.unit_id` 在 flow 房是 **0 条**
（`select count(*) from artifacts where entity_id like 'fl-%'` = 0，现行 flow 房根本进不了产物归属那条路）。

## 2. 逐条回答四个设想

### ① 「workitem 的内核是需求 / 验收，和 goal 很像」

**对，但相似的是「需求」层，不是「工作项」层。** 而且这段相似性今天已经由**新模型的 acceptance 承担了**。

| 概念 | 谁有 | 说法 |
|---|---|---|
| 一条可验收条件 | 账本：`task_units.accept`（子层）/ 工作流：`acceptance[].text` | **同一个东西的两个副本** |
| 谁验收 | 账本：人在目标页勾 `status` / 工作流：`humanDone` + run 进 completed | **两套状态、两处真源** |
| 「要做出什么」 | 账本：`title + body` / 工作流：`doc`（markdown） | 工作流那份是人手写，不来自账本 |
| 批次目的 | 无 / 无（`objective` 已随 050→简化一起消失） | 两处都没有 |

所以「workitem ≈ goal」这句话里的 goal，**更接近现行 `acceptance`**，而不是 2026-12-04 之前的多工作项矩阵。

### ② 普通会话任务能否直接建「类似 workitem」的东西

**已经是这样了，不需要新建。** 任务房今天的账本就是这套：
`unit_add` / `unit_update` / `unit_drop` / `unit_get`（`pkgs.ts/agent/entity-runtime/src/tools/units.ts`）
+ 上下文里每轮注入的 `units` 节（`system-context.ts` 的 `unitsProvider`，值由 `unitsContextValue()` 生成）
+ 界面上的目标板 / 需求详情。

真正缺的不是「建一个 workitem」，而是**它是一个清单，不是一个位置**：
账本回答「要做出什么」，从不回答「现在做到哪一步、下一步谁来做」（`docs/plans/2026-11-29-dynamic-workflow-goal.md` §1.2
的原话）。这正是 workflow 补上的那一半。

### ③ 日常对话是否就在「当前 workitem」上工作

**现在：不能，而且这个缺口是具体可指的。**

账本里**没有「当前在做哪条」这个一等字段**。唯一的近似是 `status = 'doing'`，但它是个**裸状态位**，
不是指针：

- `doingUnitOf()`（`pkgs.ts/agent/entity-runtime/src/db.ts`）用 `status='doing' ORDER BY updated_at DESC LIMIT 1` 反推 ——
  **同一任务里两条都是 doing 时，只有「最后改过的那条」能拿到产物归属**，另一条的成果会挂空或挂错；
- 产物归属就靠它盖章，所以「每个 goal 里都有一样的产物」和「106 条里 83 条落在任务级」这两个被用户报过的现象，
  根子都在这里（`artifacts.ts` 头注记的正是这件事）；
- 账本事件的正文是「账本更新：…」，没有「我现在开始做 u42」这种**可核对的入口动作**。

**要让它成立，最小改动是一条指针，不是一张新表**：任务级存 `current_unit`（谁在做 + 何时进入），
`doing` 由它在**写入时**盖章而不是事后按时间猜。这件事与 workflow 无关，是账本自己的洞。

### ④ workitem 能否跨 workflow / 日常对话是不是「手动挡工作流」

分两半，答案不同：

**(a) 跨 workflow：现在无法，且「跨」的语义还没定。** `flow_runs` 的归属是 `owner_type/owner_id`
（task | project），一个 run 只能属于一个容器；它的 `acceptance` 是**启动那一刻的拷贝**，改 spec 不影响、
但也不与账本同步（`pushSpec` 只推 stages）。所以今天两条 run 各有一份 acceptance 副本，
**同一条需求在两个 run 上被验收两次**是允许的、且没有交叉引用。

**(b) 「日常对话 = 手动挡工作流」：这个类比方向对，但现成的 `gear='manual'` 不是它。**

`gear` 是 **run 内**的开关：`manual` = bot 交完结论**停在 `pending/manual` 等人放行**
（`flow.ts` 的 `report`，界面叫「干预中」）。它的粒度是「一步一步放行」，**没有阶段的自动挡语义**
（不会自己往下走），也**不产生新阶段**。

而日常对话的特征恰恰相反：**阶段由人随时决定**（今天做 dev、明天忽然要 review），
且没有「这份 spec 说一共几段」这个上界。用 `gear=manual` 描述它，等于说「这条流水线随时等人」——
但真实情况是「连图上有什么节点都还没定」。

真正同构的那一层是：**对话 = 需求边界的协商场，workflow = 协商结果的执行场**
（`docs/plans/2026-12-04-workflow-chat-requirements.md` 的一句话）。区别只在「谁推进」：
人说话推进 vs 引擎按 verdict 推进。

## 3. 结论

1. **不能替代，也不需要替代**：goal / 需求层是**主体**（长期活着、跨 run 存在），workitem 是**某一次执行的分解**（随 run 生灭）。
   两者是「帐」与「这一趟怎么走」，2026-12-04 拆掉多工作项模型，等于已经用行动认定「这一趟不需要再分格子」
   —— 前提是一个 run 只做一件事。
2. **workitem 的唯一有价值的内核（可验收条件）已经被 `acceptance` 继承**，代价是**产生了第二份副本**
   （账本 `accept` / 工作流 `acceptance`）。这是今天**真实存在的重复真源**，见 §4。
3. **「对话在工作项上」是真缺口**，但它属于账本（缺 `current_unit` 指针），不属于工作流。
4. **「对话 = 手动挡工作流」不成立**，`gear` 是 run 内的节流阀，不是「图上有什么节点」的替代。

## 4. 由本结论直接推出、本轮已做的两件事

### 4.1 删死文件 `apps/diy2/server/workflow-state.ts`

它是 2026-12-03 「状态收敛」留下的唯一产物，旧引擎（`workflow.ts`）已由 u158 删除，于是它变成
**零引用的死文件**，而里面还活着 `WorkItemLike` / `covers` / `snapshotOf` 三个「看起来还在用」的符号
—— 下一个人搜 workitem 会先撞上它，误以为现行模型还有工作项维度。删掉。

### 4.2 `start_workflow` 去掉 `items` 参数

它是**唯一让模型以为「工作项还有位置」的入口**：工具的 description 用 300 字教模型怎么填 `covers`、
`execute` 里还有两段校验（covers 引用不存在的需求 / 每条需求都必须被覆盖），**校验通过之后宿主把它整个丢掉**。
模型为了通过校验要额外想一遍分解，人从结果里看不到任何痕迹 —— 白花的 token 与白给的假承诺。

改成：工具只收 `title / templateId / objective / requirements`，需求边界直接变成 `doc + acceptance`。
（`covers` 的整套校验一并删；将来若要恢复多工作项，应连表一起设计，而不是留一个只在校验里存在的参数。）

## 5. 没做、需要人裁的三件事

| # | 问题 | 现状 | 选项 |
|---|---|---|---|
| A | **需求两份副本**（账本 `accept` vs 工作流 `acceptance`） | 两边各写各的，无人对账 | ① start_workflow 从账本挑（要求先有 goal）；② 认可副本，但起 run 时把账本需求 id 记进 acceptance；③ 维持两份、明确「工作流那份是本次的收窄」 |
| B | **账本缺 `current_unit` 指针** | 靠 `status='doing'` + 时间猜 | ① 加指针字段（写入时盖章）；② 维持猜，接受产物归属偶发错位 |
| C | **workitem 要不要请回来** | 现行一个 run 一个单元 | ① 保持单单元（现在）；② 恢复多工作项（要连 `flow_step_runs` 加 `unit_id` + 真源冲突一起设计） |

三条都**不建议本轮动手**：A 与 B 会改动账本与工作流的耦合面，C 是模型级回退。
本轮的产出是「把问题问对」——workitem 不是 goal 的替代品，它是被删掉的那层执行分解。

## 6. 复核方法（都能当场跑）

```bash
# ① 旧表真被删了
sqlite3 ~/.diy2/diy2.db "select name from sqlite_master where type='table' and name like '%step_runs%' or name like '%workflow%'"
# → flow_step_runs（只有这一张，旧 workflow_* / step_runs 全无）

# ② flow_step_runs 没有单元维度
sqlite3 ~/.diy2/diy2.db "PRAGMA table_info(flow_step_runs)"

# ③ workflow-state.ts 无人引用
rg -n "workflow-state" --iglob '!node_modules' .

# ④ 账本两层仍在且验收填写率高
sqlite3 ~/.diy2/diy2.db "select case when coalesce(parent_id,'')='' then 'root' else 'child' end, count(*), sum(case when coalesce(accept,'')<>'' then 1 else 0 end) from task_units group by 1"

# ⑤ 工作流引擎完全不碰账本
rg -n "\bunit" apps/diy2/server/flow.ts    # → 空

# ⑥ journal 挂 unit 的比例（唯一的桥）
sqlite3 ~/.diy2/diy2.db "select count(*), sum(case when coalesce(json_extract(data,'\$.unit'),'')<>'' then 1 else 0 end) from events where event='task.journal'"
```
