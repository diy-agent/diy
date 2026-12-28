---
desc: WorkItem 账本用法（2026-12-28 批退役后）：WorkItem 直接挂 Work（无批）；open/done/closed；bot 标 done、人验收/打回；flow 游标在 Work 级（work_tasks.flow_current）
updated: 2026-12-28
---

## 一句话

**WorkItem 直接挂 Work（`work_items.task_id`）；没有「批（work_batches）」了。** 状态三态：`open`（未做）/ `done`（**bot 标完成**，待人验收）/ `closed`（**人验收过**）。

## 数据模型

- **Work**（`work_tasks`）：`flow_id`（选的工作流；null = 普通态）+ `flow_current`（阶段 id ｜ `__assess__` ｜ null = 走完 / 无 flow）+ `approval_mode`；**没有** `model_key` / `reasoning_effort` / `instructions`（Work 级覆盖三列 2026-12-28 删，无实际作用）。
- **WorkItem**（`work_items`）：`task_id` / `id`（`u3`）/ `number`（`#3`）/ `workitem`（全文，唯一的名字）/ `status` / `seq` / `assignee_bot_id` / `deliverable` / `receipt`。**只有一级**（没有父子）；不记 plan / todos / notes。
- **批（`work_batches`）整张表已删**（迁移 `151-retire-batches`）：`title` / `workItems` 顺序 / `plan` / `todos` / `git` / `notes` / `closed_at` 全消失；人的意见走对话。
- **`work_flow_events`**：Work 级执行事件（去 `batch_id`；append-only 触发器保留）。

## 谁干什么

- **WorkItem 勾选只有 bot / AI 能做**：每做完一条立刻 `workitem_upsert` 标 `status: "done"`；**人界面没有打勾按钮**。
- **人做两个动作（WorkItem 级）**：
  - **验收**（`workItems.accept`）：`done` → `closed`；`open` 的条目不能验收；
  - **打回**（`workItems.reject`，可带 reason）：`done` → `open`，原因写 journal（decision）。
- `workitem_upsert` / `workitem_get` / `workitem_list` / `workitem_drop`：**没有 `batch` 参数**；新建直接挂 Work。
- **done 的判据（2026-12-23 用户裁）**：开发活动完成（worktree 里功能做完、测试过、开 PR 交 review）就算 done；review / 合入 / 上线是流程层（flow），不改 WorkItem 状态。
- **调查不是目的**：「调查 X 能不能优化」问题没解决（没落地 / 没有可验证依据证明无解）不标 `done`。

## flow（可选，Work 级）

- 选流在 `work_tasks.flow_id`（null = 普通态；选了 flow = 工作流态）。全局配置真源 `<home>/flow/`：`index.json` + `flows/<flowId>/flow.json` + `specs/<specId>/spec.json` + `settings.json`（`approvalMode` 缺省 auto）。
- **游标只记当前阶段**：`work_tasks.flow_current` = 阶段 id ｜ `__assess__`（待评估）｜ `null`（走完）。视图 `flowView(catalog, taskFlowId, flowCurrent, events?)` 按 current 位置推每步 `state: done | current | pending`（事件里补 `at` / `skipped` / 最近 `reject`）。
- **阶段动作**（工具 `flow_move` / RPC `flows.advance / skip / assess / reject / events`）：
  - `advance` 推进到下一阶段（末阶段 → null）；`skip` 跳过当前阶段；
  - `reject` 打回到更早阶段（`to` 必填，只能往回；已走完可选任一阶段；`reason` 可带）；
  - `assess` 待评估 → 选一个阶段（`to` 必填）。
  - 每次动作改 `flow_current` + 追加一条 `work_flow_events`（只追加历史，不作闸门）。
- **换流 / 启用流**（`tasks.update flowId` 变到非 null）：`flow_current = '__assess__'` + 记 `switch` 事件；退回普通态（flowId → null）不动 `flow_current`。
- **模板改版**（`flows.saveFlow` / `resetFlow`）：绑该流且当前阶段已不在新模板里的 Work → `__assess__` + switch 事件（reason「模板阶段已失效」）；只改标题 / 提示不影响游标。
- **验收不绑 flow**：WorkItem 级验收/打回只看条目自身状态；flow 是 Work 级进度（flow-loop 会监督没收尾/停滞）。
- **审批挡**（`work_tasks.approval_mode` = `auto`/`human`/null 跟随全局；全局 `<home>/flow/settings.json` 缺省 auto）：`auto` 自动挡允许 bot 调验收（flow-loop 自动挡只在只读关 + 开关开 + 授权时收掉 done 条目）；`human` 人参与挡只允许人点验收/打回。

## 上下文

- `vars.workItems`（**唯一账本节，没有 `vars.batches`**）：
  - `items`：全量 WorkItem 列表（seq 序一行一条：`- [open|done|closed] #3 首行 (u3)`）；超 40 行 / 4KB 退化成摘要（只给 counts + note）；
  - `counts`: `{ open, done, closed }`；
  - `flow`：有 flow 时带 `{ id, name, spec?, steps[{id,title,state,hint?,at?,skipped?}], current, assess, done, reject? }`；
  - `approvalMode`、`hint`（B 档提醒：账本空 / 有 done 待验收 / 有 open / flow 没走完 / 有人发言）。
- 提醒文案（`workItems-remind.ts`）三档（A prompt / B envelope / C tool）照旧；提醒里的动作是 `workitem_upsert` 标 done、`flow_move` 推阶段；验收归人。

## RPC

- `workItems.list / get / text / storage / setWorkItem / accept / reject / close / remove / artifacts`
- `flows.list / saveSpec / removeSpec / resetSpec / saveFlow / archiveFlow / unarchiveFlow / resetFlow / source / settings / saveSettings / advance / skip / assess / reject / events`
- `tasks.update flowId / approvalMode`；`projects.create/update workSpecId`
- **删掉**：`batches.*` 全域、`workItems.acceptBatch`。

## 界面

- **Work 页已删（`/work/<id>` 没了）**：`/work/<id>` 与 `ref:task` = 聚焦该 Work（`tasks.focus`）+ 回到所属 dir bot 页（project 页）；Work 显示在项目页左栏「工作」视图（Works 卡片：WorkItem 列表 + done 条目「验收 / 打回」）。
- 「待我处理」= 待答提问 + 该 dir bot 下 Work 中 `status=done` 的 WorkItem（不再有批）。
- 任务页「目标」视图：WorkItem 列表 + 工作流条（Work 级：推进 / 跳过 / 打回 / 待评估选阶段）；「源码」面板 = 存储（work_items）/ 任务（work_tasks 那一行）/ 上下文（vars.workItems YAML）。
- 账本界面不轮询：`ledger.changed` 广播 → `useLedgerChange` 重拉 `workItems.list`。

## 历史

- 2026-12-09：一级账本（父子退役）；2026-12-12 ~ 2026-12-27 曾以「批（work_batches）」为容器（plan/todos/notes/验收收批）—— **2026-12-28 整批退役**，回归 WorkItem 直接挂 Work + 人验收/打回。
- 旧 `vars.batches` / `batch` 工具 / `batches.*` RPC / `workItems.acceptBatch` / Work 级覆盖三列 / `#B2` 批号引用 —— 已删，别接回来。
