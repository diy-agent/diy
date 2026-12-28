> 状态：实施中 · 2026-12-28 · 批（work_batches）彻底退役
>
> 目标：批从数据 / 工具 / RPC / flow / 上下文 / UI 全面退场；WorkItem 直接挂 Work；flow 迁 Work 级；删 Work 页；删 Work 级覆盖三列；左栏工作列表迁 viewset。
> 相关：`docs/plans/2026-12-27-bot-first-architecture.md`（核心概念只有 Bot / Work / WorkItem / Session / Turn + 可选 FlowRun，没有「批」）。

# 批（work_batches）彻底退役

## 0. 一句话

**WorkItem 直接挂 Work（`work_items.task_id`）；批（`work_batches`）整张表退役；flow 游标从批上移到 `work_tasks.flow_current`；验收/打回变成 WorkItem 级动作（人操作）。**

## 1. 用户拍板（2026-12-28）

1. 彻底退役批（`work_batches`）：前后端一起改 —— UI 不再有「批 / 收批 / 待验收批」，模型层也去掉批。
2. 删 Work 页（`/work/<id>`）：整页删掉，内容并进 Works 卡片。
3. 删 Work 级覆盖三列 `model_key` / `reasoning_effort` / `instructions`（只写进 `vars.work`，不真切模型不改 system 指令，无实际作用）。
4. 左栏工作列表（待我处理 + Works 卡片）从 `ChatBody` 挪到工作台项目页左栏 viewset。

## 2. 数据模型

### 2.1 表变化（迁移 `152-retire-batches`）

| 对象 | 变化 |
|---|---|
| `work_batches` | **DROP**（含索引 `work_batches_task` / `work_batches_one_active` 等） |
| `work_tasks.model_key` / `reasoning_effort` / `instructions` | **DROP COLUMN** |
| `work_tasks.flow_current TEXT` | **ADD COLUMN**：当前 flow 阶段 id ｜ `'__assess__'`（待评估）｜ `NULL`（走完 / 无 flow） |
| `work_flow_events` | 重建：**去掉 `batch_id`**（列：`id, task_id, at, kind, from_stage, to_stage, flow_id, "by", reason`），保留 append-only 触发器；索引 `(task_id, at)` |

回填：

- `work_tasks.flow_current`：对 `flow_id` 非空的 task，取该 task **最近的未收批**（`closed_at IS NULL`）的 `work_batches.flow.current`；没有未收批再取最近一批（含已收）的 `flow.current`；都没有 = NULL。
- `work_flow_events`：原样拷贝（丢 `batch_id`），历史事件按 task 级保留。

保留但不再写：

- `work_delegations.parent_batch_id` / `child_batch_id` 列保留（历史数据），新委派一律 `null`。

迁移规矩（`.diy/knowledge/dev/migration.md`）：新建 `pkgs.ts/core/migration/src/152-retire-batches.ts`，注册 `index-list.ts`（`m152`）；`done(rt)` 覆盖全部新资源（`!hasTable('work_batches')` 且 `flow_current` 在且三列不在且 `work_flow_events` 无 `batch_id`）；`./sha.sh migrate checksums` 重生成；`./sha.sh migrate verify` 在 prod 副本演练。**不改 `db.ts` 的 003 基线建表**（老迁移依赖旧列，删除只在 152 里做，与 `134-drop-task-fields` 同法）。

### 2.2 WorkItem 状态（不变）与验收 / 打回（改 WorkItem 级）

- `open`（未做）→ `done`（**bot 标完成**，待人验收）→ `closed`（**人验收过**）。
- `workItems.accept`（已有，人/actor）：只接受 `done` → `closed`；`open` 拒绝（「还没标完成，不能验收」）。审批挡沿用 `assertAcceptActor`（`human` 挡只允许人；`auto` 挡允许 bot 调）。验收不再被 flow 闸挡（flow 是 Work 级进度，不是条目验收条件）。
- `workItems.reject`（**新增 RPC**）：`done` → `open`；`reason` 写入 journal（kind `decision`，「人打回了 WorkItem #N（标题）：原因」）+ 房间公告。
- 批级 `notes`（修改要求）机制随批删除；人的意见走对话。
- 批级字段全部取消：`title` / `work_items` 顺序 / `plan` / `todos` / `git` / `notes` / `closed_at` / `closed_reason`。

## 3. flow 迁到 Work 级

- 选流仍在 `work_tasks.flow_id`；游标改成 `work_tasks.flow_current`。
- **唯一算法** `@diy-agent/protocol/src/flows.ts`：
  - 删 `BatchFlowState` / `parseBatchFlowState` / `deriveBatchStatus` / `statusWithFlow` / `BatchStatus`；
  - `BatchFlowView` → `FlowView`、`BatchFlowStepView` → `FlowStepView`、`batchFlowView(...)` → `flowView(catalog, taskFlowId, current, events?)`（`current` 就是 `string | null`）；
  - `FlowEventRecord` 去掉 `batchId`。
- 动作规则（与批时代语义一致，作用对象从「某批」变成「这个 Work」）：
  - `advance` / `skip` / `reject` / `assess`：纯判据 `transitionFlow` 不变；
  - 每次动作：改 `work_tasks.flow_current` + 追加一条 `work_flow_events`（`by` 按 actor）；
  - 换流 / 启用流（`tasks.update flowId` 变更到非 null）：`flow_current = '__assess__'` + 记 `switch` 事件（reason「启用工作 / 切换工作流」）；退回普通态（flowId → null）不动 `flow_current`；
  - 新建 task 带 `flowId`：`flow_current` = 该流第一步；
  - 模板改版（`flows.saveFlow` / `resetFlow`）：绑该流且 `flow_current` 非 null、非 `__assess__`、已不在新模板步骤里的 task → `__assess__` + `switch` 事件（reason「模板阶段已失效」）；标题/提示改动不影响游标。
- RPC：
  - **删整个 `batches.*` 域**（`batchesApi`）；
  - `flows` 组新增：`advance` / `skip` / `assess` / `reject`（input `{ id }` + `to` / `reason` / `actor`）、`events`（`{ id }`）；不再需要 `assessAll`（一个 Work 只有一个游标）；
  - `workItems.accept` 保留；新增 `workItems.reject`；删 `workItems.acceptBatch`；
  - `workItems.text` / `storage` 去掉批（`storage` 只回 `workItems` + `task`）。
- `flows.source` 运行数据：`tasks` 里带 `flowCurrent`，不再输出 `batches`。
- 工具：**删 `work-tools/src/batch.ts`**（`batch` 工具）；新增 `flow_move` 工具（`action: advance|skip|reject|assess`，`to?`、`reason?`）供 bot 在 Work 级推 flow；`workitem_upsert/get/list/drop` 去掉 `batch` 参数与批逻辑。
- `flow-loop` 监督器改 Work 级快照（`task` 带 `flowCurrent`，不再有 `batches` / `notes`）：
  - findings：`template-missing`、`assess-needed`（`flowCurrent === '__assess__'`）、`flow-incomplete`（flow 未走完且没有 open WorkItem）、`awaiting-accept`（有 `done` 的 WorkItem 待验收；`eligibility` 含审批挡 / 模板失效）、`stalled`（有 open WorkItem 或 flow 未走完且长时间无进展；`blockedBy` 去掉 notes 分支）；
  - 自动挡动作 = 把 `done` 的 WorkItem 收成 `closed`（`acceptDoneWorkItems`，CAS 指纹 = `flow_current + workitems 状态 + updatedAt`），仍在只读 / 独立开关 / 审批挡授权内才动作。

## 4. 上下文 / 提醒 / 文案

- **删 `vars.batches`**（`batchesContextValue` / `batchesProvider`），`vars.workItems` 恢复为 **Work 全量 WorkItem 列表**（不再分批）：
  ```yaml
  workItems:
    flow?:            # 有 flow 时：{ id, name, spec?, steps[{id,title,state,hint?,at?,skipped?}], current, assess, done, reject? }
    items?:           # 全量（seq 序）："- [>] #3 WorkItem首行 (u3)" / 或结构化 { id, number, workitem, status }
    counts: { open, done, closed }
    approvalMode?: auto | human
    hint?: ...
  ```
  超线退化：行数 / 字节超限 → 只给 `counts` + `note`（全量用 `workitem_list`）。
- `system-context.ts`：删 `batchesProvider`；`workItemsProvider` 直接 provider；`MAP_SECTIONS` 去 `batches`；`workProvider` help 去掉批 / `batch` 工具字样；`api.ts` 域说明、`compaction` 提示里提批的文案同步改（grep「批」）。
- `workItems-remind.ts`：`LEDGER_SHAPE` / `promptReminder` / `envelopeHint` / `RemindState` 改 WorkItem 级：
  - `waiting` = 已 done 待验收的 WorkItem 标签（`#3` 等）；
  - `flowPending` → 单个 `flowStep?: string`（当前阶段 / 待评估）；
  - 文案：bot 负责标 done；验收由人点（`human` 挡）或自动挡由 flow-loop 自动收；不再有 `batch` 工具 / 批号 / 修改要求。
- 删除 `batch` 引用记号处理（`parseChatRefs` 的 `batch` 分支、`refTargetsOf` 的 batches）；`ref` 渲染里的 batch 分支同步清理（`rfk.ts` / `CiteChip` 按实际引用调整）。

## 5. UI

### 5.1 删 Work 页（`/work/<id>`）

- `apps/diy/src/workbench/WorkPage.tsx` **删**；`pages.tsx` 去掉 `workPage` 与 `work-overview` / `work` 的 placement（`workItems` view 只留 `task` 的 detail；`diag` view 去 `work`）；`App.tsx` 去掉 `isWorkPage` / `workPage` 逻辑。
- `FocusWorkBar`（当前聚焦 Work 条）保留，迁到 `pages.tsx`（或小文件），点击不再去 Work 页（改为聚焦该 Work）。
- 地址：`WORK_PAGE` 从 entity-chat 移除；`/work/<id>` 与 `ref:task` 行为 = **聚焦该 Work（`actions.focusWork(workId, true)`）+ 导航到所属 dir bot 页**（project 页）。
  - `address.ts`：`entityAddressOf(task)` → 所属 dir bot 页（project 地址）？Work 不是可寻址容器页 —— `task` 类型地址统一落到所属 project 页（`/project/<local>`）；`/work/<id>` 与旧 `/task/<id>`、`/chat/<taskId>` 都归一成「聚焦 + project 页」。
  - `store.tsx`：`resolveLegacyWorkAddress` 改成返回 project 地址并触发 focusWork（或首屏 resolve 后用 effect 应用）；`isKnown` / `selectedId` 去掉 WORK_PAGE 分支。
- 删 Work 级覆盖（模型 / 推理强度 / 指令）与旧历史对话 UI（随 WorkPage 一起删）；`tasks.update` 仍可改 `model_key` 等？—— 后端同样去掉 Work 级覆盖列后，`tasks.update` 不再接受这三项；`vars.work` 不再输出它们。

### 5.2 左栏工作列表 → 项目页左栏 view

- `projectPage` 左栏 `area('detail')` 放两个 view，**顺序决定默认选中**（`activeOf` 取 `views[0]`）：
  1. `defineView({ id: 'works', title: '工作', placement: { project: { area: 'detail' } }, render: () => <ProjectWorksView /> })` —— **默认选中**（放在 `wbViews` 靠前 / 在 `detail` 之前）；
  2. 现有 `detail` view（「项目信息」——DocsMounts + InfoCard）保留并列。
- `ChatBody` 不再渲染 `BotSideColumn`；`BotSideColumn` 内容移进 `ProjectWorksView`（项目页左栏）。
- 中间对话区与左栏的联动（点 worker → 切到 worker 会话；头像 → 回 dir bot 会话；点待答 → jumpToAsk）用一个模块级小 store（`useSyncExternalStore`）在 `ProjectWorksView` 与 `ChatBody` 之间共享（同一页面内即可）。
- Works 卡片（原 `BotSideColumn`）：
  - 「待我处理」：待答提问（点 → `jumpToAsk`）+ **待验收 WorkItem**（该 dir bot 下 Work 中 `status === 'done'` 的 WorkItem；不再有批）；
  - Works：每个 Work 一张卡，卡内直列 WorkItem；`done` 的条目给**「验收」「打回」**按钮（人操作：`workItems.accept` / `workItems.reject`）；
  - 保住 u62/u63：点带 worker 的条目 → 中间区切 worker 会话；dir bot 头像入口回管理者会话；worker 会话返回。
- Task 页「目标」视图（`WorkItemBoardView`）改 WorkItem 级：去掉批卡 / 历史批 / 修改要求 / git / plan / todos；列全量 WorkItem，`done` 可验收 / 打回，`open` 可删除 / 改正文；flow 条（`WorkflowBar`）改 Work 级（显示当前阶段 + 推进 / 跳过 / 打回 / 评估；不再按阶段筛批）。
- 清理：删 `BatchPanel.tsx` / `useWorkItemBatches.ts` / `useWorkItemBoard` 的批部分（保留 board / WorkItem 写入）；`chat-transport-rpc` 删 `batches` 客户端（类型 `WorkItemBatchView` 等），`flows` 加 advance/skip/assess/reject/events，`workItems` 加 `reject`、删 `acceptBatch`。

## 6. 测试

- 删 / 改提批的旧断言：`workitem-batch*.test`（改新模型）、`batchNotesIme.test`（删）、`workItemBoardList`（改 WorkItem 级）、`workitem-flow.test`（改 task 级 flow）、`flow-loop` 测试（改 Work 级快照）、`rpc.test` / `chat-refs.test` 等。
- 新增：迁移 152 测试（老库副本：work_batches 没了、work_tasks 三列没了、flow_current 回填、work_flow_events 去 batch_id）；`workItems.reject`；`flow_move` 工具；`flows.advance` 等 RPC。
- `./sha.sh migrate checksums` + `./sha.sh migrate verify`（prod 副本）；`./sha.sh check all`、`./sha.sh build-pkgs` 必须 EXIT 0。

## 7. 文档 / 知识

- `.diy/knowledge/rule/workitems.md` 重写为 WorkItem 级口径（无批、人验收/打回、flow 在 Work 级）。
- `docs/standards` / `.diy/knowledge` 提批处同步改（grep「批 / batches」）。
- 本仓外 `~/.agents` 的 `dev-flow-*` skill 提批处在回执里列出，交 owner 改。

## 8. 实施顺序（commit 分块，Signed）

1. 设计文档（本文件）。
2. 后端：协议（flows / api / types）→ 迁移 152 + checksums → work store/work-tools/work-contracts → entity-runtime（context / remind / bot-runtime / history）→ flow-loop → server app.ts → 测试。
3. 前端：entity-chat（address / store / workItems / board view / transport）→ apps/diy workbench（pages / ProjectWorksView / App）→ 测试。
4. 收尾：知识 / standards / 文案、migration verify、check all、build-pkgs、lab 验证（playwright 1280×800）。
