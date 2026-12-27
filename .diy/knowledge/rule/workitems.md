---
desc: WorkItem与批次用法：WorkItem必属某批；批状态按内容派生（未开始 / 进行中 / 待验收 / 已收）；bot 标 done；默认自动挡（bot 可验收收批）· 人参与挡人点验收；工作规范 + 共享工作流；plan / todos 是 bot 内部记录
updated: 2026-12-27
---

## 两层，一句话各自管什么

- **WorkItem（workitem）= 一句能被验收的WorkItem**：`workitem`（全文，唯一的名字）+ `status`：`open`（没做完）/ `done`（**bot 标注完成**）/ `closed`（**验收收批后**）+ 来源。步骤 / 做法 / 验收口径**不写在WorkItem上**。
- **批次（batch）= 这批是怎么回事**：`title` / `flow`（**只记当前阶段**：`{ current: stageId | '__assess__' | null }`）/ `status`（派生）/ `workItems`（有序 = 做的顺序）/ `plan`（做法；验收场景、跨条约束也写成这里的「验收：」/「约束：」段）/ `todos` / `git`（现场列表，每项 `{worktree, branch, pr}`，可多条） / `notes`（人的修改要求，未收掉会挡验收） / `updatedAt`。
- **WorkItem必属某一批**：没有「待选池」。**建批与WorkItem分开**（2026-12-20 用户裁）：新批先 `batch({ action: "create", title })` 显式建，再 `workitem_upsert({ batch, items })`（`batch` 新建必填；**不再自动建批**）。

## done 的判据（2026-12-23 用户裁）

- WorkItem是**用户要的结果**（结果导向），不是过程：设计稿 / 计划 / check / PR 都不是WorkItem，不写进WorkItem / 批次。
- **调查不是目的（2026-12-27 用户裁）**：「调查 X 能不能优化」这类WorkItem，报告写完 ≠ 完成 —— 本质是**解决问题**；问题没解决（该落地的优化没落地 / 没有可验证依据证明无解）就不标 `done`。报告只是过程产物。
- WorkItem只有**开发活动层**的 done：**worktree 里功能做完（测试过、开 PR 交 review）就算 done**（`workitem_upsert` 标 `"done"`）。
- review / 合入 main / 上线 / 「验收」是**流程维度**的事，不改变WorkItem状态（验收收批才 `closed`）。
- **流程维度 → task 级 flow + 批的 `current`**（2026-12-24 批 24 v3）：工作流挂 **task**（`work_tasks.flow_id`；`null` = 普通WorkItem态，默认工作态，不再有「启用工作」开关）；
  全局配置是**共享工作流 + 工作规范**目录 `<home>/flow/`：`index.json`（flows / specs 顺序）+ `flows/<flowId>/flow.json`（共享工作流定义）+ `specs/<specId>/spec.json`（工作规范 = 工作流集合 + 预留扩展字段）；
  批的 `work_batches.flow` **只记当前阶段** `current`（不再存步骤打勾）；**current 没走完（非 null）会挡住验收**（第三道闸）。
  阶段动作 / 换流 / 模板改版记到 append-only 表 `work_flow_events`（只作历史，不作闸门）。
  **审批挡**（`work_tasks.approval_mode` 覆写 → 全局 `<home>/flow/settings.json`，缺省 `auto` 自动挡）：`auto` 由 agent 自己 `batch action=accept` 收批；`human` 人参与挡由人点验收。

## 批次状态（按内容派生，2026-12-20 用户裁）

2026-12-20 前是三态手工（prep / active / closed）且「同一任务最多一条 active」（唯一索引）。实测它把「正在做」和「人验收的槽位」混成一件事：人验收是异步的（没 rebuild / 忘了 / 先干别的），待验收的批占着槽位，下一批 start 不了；真实工作本来就是跨批交错的。**现在没有「唯一进行中」槽位**，状态由内容算：

- `not_started`（未开始）—— 未关闭 + 批里还没有WorkItem；
- `in_progress`（进行中）—— 未关闭 + 还有WorkItem是 `open` **或 flow 没走完**（**多条批可同时进行中**）；
- `awaiting_accept`（待验收）—— 未关闭 + 批内WorkItem全 `done` **且 flow 走完**（无 flow 的批只看WorkItem）；
- `closed`（已收）—— `closed_at` 非空（验收结束，或取消；取消的批可以 `restore` 恢复）。

落库只有 `closed` / `open`（`closed_at` 决定）；没有 `start` 动作、没有 `status` 写字段。未关闭的批按 `updatedAt`（写批 / 批内WorkItem变更都会触碰）倒序排 —— 卡片上直接写「最后更新」相对时间（1m / 1d 那种，与任务列表同一个格式器）；2026-12-21 去掉了「最近在做」焦点标签。

## 工具面（`workitem_*`，多值）

- `batch({ action: "create", title })`：**显式建批**（新建的批是 `not_started`）。
- `workitem_upsert({ batch, items })`：新建 / 修改，一次多条；**新建必须给 `batch`**（不给就报错，指路 `batch create`）；改已有WorkItem（给了 `id`）可省 `batch`；做完一条**立刻**把它的 `status` 标 `"done"`（可一次多条）。
- `workitem_get({ ids? | batch? })` / `workitem_list({ batch?, status? })`：查询也能一次多条 / 按批取。
- `workitem_drop({ ids, reason })`：一次删多条（从所在批移走 + journal 记原因）。
- `batch({ action })`：`create` / `update` / `advance`（推进当前阶段 → 下一阶段；末阶段 → 走完 `null`）/ `skip`（这步不做 → 下一阶段）/ `reject`（**打回**到更早阶段：`to` 必填，可带 `reason`）/ `assess`（待评估 → 选一个阶段：`to` 必填）/ `reply`（给人提的修改要求盖章）/ `accept`（**自动挡**验收收批）/ `close`（取消）/ `restore`（恢复取消的批）。
  - 没有 `type` 了（批 24 退役批次类型）：**默认工作态**——任务没选流 = 普通WorkItem态（有账本 / 能建批，批无 flow）；选了流 = 工作流态（流程化，按阶段走）。
  - 新批 `create` 的 `current` = 这条 flow 的第一个阶段；回包带 `flow.steps`（`state: done/current/pending`）与 `flow.current` / `flow.assess`。
  - `advance` / `skip` 只推当前阶段（不能跳步；要回到更早阶段用 `reject`）；待评估（换流 / 模板改版后）先 `assess` 选阶段。
  - `reject` 只能**往回**（`to` 必须是当前阶段**之前**的；已走完时任意阶段），把 `current` 设回 `to` 并记一条执行事件（`reason` / `by`）—— **WorkItem状态不动**。批卡从执行事件里派生「上次打回」行。
  - 每次动作都追加一行 `work_flow_events`（`advance/skip/reject/assess/switch`），只作历史回看 / 上下文参考，**不作闸门 / 不算勾选**。
- **验收**：闸同上；`auto`（默认自动挡）由 agent `batch({ action: "accept" })` 自行收批（批 `closed`、WorkItem `closed`）；`human` 人参与挡由人点（RPC `batches.accept` / `workItems.acceptBatch`）。人随时可打回 / 写修改要求。
- **没有 `start`**：状态是派生的，不用手工开始。

## 勾选与验收（2026-12-17 用户：全 AI 负责）

- **WorkItem勾选只有 bot / AI 能做**：人界面**没有打勾 / 勾选按钮**；人只写修改要求（`notes`）+ 打回（人参与挡还点验收）。
- 人写错的修改要求 / 作废的可以**删掉**（修改要求行上的删除按钮 / RPC `batches.removeNote`）：删掉后不再挡验收（2026-12-20）。
- bot 没标 `done` = 活没交付（自动挡收不了批 / 人参与挡人也验不了）。
- 任何未关闭的批都能直接验收：WorkItem全 done + 修改要求全收掉即可。

1. 批里**WorkItem全部标成 `done`**（bot 标注的完成）；
2. 人的修改要求全部收掉（`notes` 里还有 `todo` / `check` 会被拒）；
3. 有 flow 的批：**`current === null`**（走完；不做的阶段用 `skip` 跳过）—— 待评估 `__assess__` / 还有当前阶段都挡验收；无 flow 的批跳过；
4. 验收收批（自动挡 bot `batch action=accept` / 人参与挡人点）→ `workItems` 里还 open 的 `done` 一次全关成 `closed`、这批 `closed`。

`todos` 不挡验收（它只是 bot 的内部记录）；`plan` / `todos` 不是给验收看的。要记的决策 / 踩坑 / 里程碑 / 进度写 `journal`（`memo` 字段 2026-12-22 已删，与 journal 重复）。

## 工作规范 + 共享工作流（2026-12-24 批 24 定稿 v3）

- **两层概念**：**工作流（flow）** = 阶段模板（独立共享，可被多个规范引用）；**工作规范（spec）** = 一组工作流 + 预留扩展字段（目前无）。系统自带内置默认规范 `default`（名字「默认规范」）与内置示范 flow `dev` / `bug`。
- **目录真源** `<home>/flow/`：`index.json`（`{ flows: [id…], specs: [id…] }`）+ `flows/<flowId>/flow.json`（FlowDef：`id/name/builtin?/archived?/steps[{id,title,hint?}]`）+ `specs/<specId>/spec.json`（WorkSpecDef：`id/name/builtin?/flows[flowId…]` + 扩展字段原样保留）+ `settings.json`（`{ approvalMode: 'auto' | 'human' }`，缺省 auto）；
  旧 `flows.json`（scopes/types/flows）与 v2 目录（workForms + specs/<flowId>/flow.json + formId）首次读自动转 v3（留 .bak / 覆盖写）；flow 可归档不可删，内置可恢复默认；规范有内置默认（不可删）和被项目引用检查。
- **项目选工作规范**（`work_projects.work_spec_id`；null / 找不到 → 默认演示规范）：换规范时，其下任务里 flow 不在新规范 → **拒绝并列出任务**。
- **task 级工作流**（`work_tasks.flow_id`；null = 普通WorkItem态）：**默认工作态**，不再有「启用工作 / 关闭工作」开关；选择流 = 工作流态（只可选项目规范里、未归档的流）；换流把未收批 `current` 置 `__assess__`、记 switch 事件（不清事件；已收 / 已取消批不动）；**启用/切流**（含从普通WorkItem态选流）也把旧未收批置 `__assess__`（不把 flow=null 当走完）。
- **审批挡**（`work_tasks.approval_mode` = `auto`/`human`/null 跟随全局；全局 `<home>/flow/settings.json` 缺省 auto）：`auto` 自动挡 —— 闸过了 agent 用 `batch action=accept` 收批；`human` 人参与挡 —— 人点验收。人随时可打回 / 写修改要求。
- **批的 flow 只记当前阶段**：`work_batches.flow = { current: stageId | "__assess__" | null }`（`null` = 走完）；视图 `batchFlowView(catalog, taskFlowId, batch.flow, events?)` 按 current 位置推每步 `state: done | current | pending`（事件里补 `at` / `skipped` / 最近 `reject`）。
- **模板改版**（`flows.saveFlow` / `resetFlow`）：只改标题 / 指令 → 在办批保留 `current`；**增删 / 重排 / 换阶段 ID** → 绑这条流的任务在办批置 `__assess__`（记 switch 事件，reason「模板阶段变更」）。
- **界面**（自有 UI，不另建工作台）：任务页左栏顶部「工作流条」= 普通WorkItem态（「参与工作流」选项目规范下的流）或 工作流态（当前流 + 顶部**阶段条** 点阶段筛批 + 切换工作流 / 返回普通WorkItem态）；右侧审批挡（自动挡 / 人参与 / 跟随全局）；账本常驻；
  批卡去批次类型下拉、显示「flow N/M · 当前 X」+ 步骤（`✓` done / `→` 当前 / `–` 跳过 / `○` 未到）+ 推进 / 跳过 / 打回（有更早阶段时）/ 评估（待评估时）+ 上次打回行；
  设置页「工作流与规范」：左列规范（新建 / 选）+ 全局默认审批挡；主区：规范编辑（名称 + 包含的工作流）、工作流编辑（整页纵向阶段卡片：可编辑、拖动排序 / ↑↓、阶段指令用多行编辑器）、项目的工作规范分配；顶部「可视化 / 源码」切换（源码 = `<home>/flow/` 实际落盘文件原文）。
- **上下文 / 提醒**：`vars.batches[批号].flow` 带 `{ id, name, spec?, steps[{id,title,state,hint?,at?,skipped?}], current, assess, done, reject? }`，`status` 接 flow（没走完 → 进行中）；`vars.workItems.approvalMode` = 生效审批挡；提醒文案按挡位（auto → 提醒 `batch action=accept`；human → 提醒「等你验收」）。
- **依赖层次**：形状 + 纯判据 → `@diy-agent/protocol/src/flows.ts`（`FlowCatalog / WorkSpecDef / defaultFlowCatalog / batchFlowView / transitionFlow / flowGateError / rejectTargets / assessTargets / effectiveApprovalMode / specOfProject / flowInSpec`）；存储 / 闸门 / 事件 → `@diy-agent/work/store`；目录读写 → `@diy-agent/diy2-runtime`；宿主端口 → `@diy-agent/work-contracts`；UI 只依赖 `protocol` + `chat-transport-rpc`。
- **迁移 144-task-flow**：加 `work_projects.work_spec_id` / `work_tasks.flow_id` / `work_tasks.approval_mode` / `work_flow_events`（append-only 触发器）/ `work_backfill`；启动回填（`backfillFlowTaskLevel`，幂等标记 `flow-task-level`）：项目规范默认演示规范 / 从 flow 所属规范推、任务 `flow_id` 取最近非 chat 批的 type 映射、批旧打勾态 → `current`（异流在办批 `__assess__`）、无 flow 任务的批 flow 置 null（普通WorkItem态照常显示）、删 `work_batches.type` 列。
- RPC：`flows.list / saveSpec / removeSpec / resetSpec / saveFlow / archiveFlow / unarchiveFlow / resetFlow / source / settings / saveSettings`；`batches.advance / skip / assess / reject(to, reason?) / events`；`tasks.update flowId / approvalMode`；`projects.create/update workSpecId`。

## 取消（close）与恢复（restore）

- `close` = 取消这批：**未关闭的批都能取消**；只打 `closed_at`，**成员留在批上不动**（不挪去别的批、不删、不关WorkItem）。
- `restore`（RPC `batches.restore`）= 恢复取消的批：清掉 `closed_at`（回到未关闭，状态按内容再派生），成员原样还在。
- `workitem_drop` 才是真删（并落 journal 说明原因）。

## vars（上下文）

- `vars.batches`：**未关闭批次**的 **map**（key = 批号；`status` 是派生三态 `not_started` / `in_progress` / `awaiting_accept`）—— 每个批是一个动态单元（`batches['1']`），改哪批发哪一条增量。
- `vars.workItems`：只剩 `counts`（open / done / closed）+ `hint`；全量WorkItem在 `batches` 里。

## 任务数据在哪看（2026-12-20）

- 任务数据只有一份：库里 `work_tasks` 行（2026-12-21 删了 `task.md` 导出物 + `summary` / `body` 两列；存量 `task.md` 首次启动时清掉）。
- 界面：WorkItem视图的「源码」面板有三个 tab —— `存储`（work_items / work_batches 原样）/ `任务`（work_tasks 那一行）/ `上下文`（注入 system 的 YAML）。

## 界面刷新（2026-12-20）

- 账本界面**不轮询**：服务端在 store 写钩子上广播房间事件 `ledger.changed`（30ms 合并同一 tick 的多次写），
  界面 `useLedgerChange` 收到（或重连 `ready`）就重拉 `workItems.list` / `batches.list`；本机写操作也立刻重拉一次。

## 委派（delegation）与子批（2026-12-25 用户裁）

- **轻量委派是默认且唯一途径**：`delegation.delegate` 不再给子任务建派活批 / 子WorkItem（`work_delegations.child_batch_id` 留空 = null，返回的 `batch` 为 null）；子任务的说明走首条消息（标题 + 可选 workItems + plan；没给 workItems 就标题 + plan）。`workItems` 入参可选。
- `tasks.spawn` 兼容壳保持旧语义：仍给子建派活批 + 子WorkItem（内部 delegate 带 `withBatch: true`，只有它这么走）。
- `vars.task.parent` / `parentWorkItem` / `delegationId` 等上下文注入不变。
- **events 唯一真源**：`work_delegation_events`（append-only）是委派状态的真源；`work_delegations.status` / `summary` 是**投影缓存**（快查用），由事件重放可重建 —— `@diy-agent/delegation` 的 `replayDelegationStatus` / `replayDrift` 做重放一致性机检（事件重放 == 行上缓存，有单测）。
- **委派 settled / reclaimed ≠ 子账本收口**：delegation 不查子任务的批 / WorkItem，也不改父WorkItem状态（父WorkItem done 仍由父 bot 自己 `workitem_upsert`，批的验收归人 / 自动挡）；不要拿委派状态当子批收口判据。
- **子任务 open / close 是基本状态（2026-12-26 用户裁：像归档一样自由）**：
  - **随时可单独开 / 关**：`tasks.update status='open'|'closed'` 对 delegate 子任务**没有闸门**（不按「已完成」拦、不拒重开；关时盖 `closedAt` + 清 pin（子关不碰父）；开时清 `closedAt`）；子关不碰父。
  - **父→子级联保留**：父关 / 重开仍级联整棵委派子树（`cascadeStatusToDescendants`，关时顺手给子树委派结算）；删父连带整棵子树。**pin 仍随父**（子任务不能单独置顶，`task/pin-child-not-allowed`）。
  - **批量便捷口（不是闸门）**：`tasks.closeCompleted({ parentId, ids? })` → `{ parentId, closed, alreadyClosed, skipped: [{ id, reason }] }` —— 只批量关「已完成」的子任务（`pendingCloseOf`：无未结WorkItem + 批全收 + 有委派记录时已收口；旧 `tasks.spawn` 无委派记录只看前两条），未完成的进 `skipped` 带原因；幂等；`ids` 缺省 = 该父任务名下全部 delegate 子任务。
  - **委派收口自动关闭**：子回报 `merged`、父 `reclaim`、结算回执（`settled` / `failed` / `stopped`）时自动把子任务标 `closed` 收进历史（`onConcluded`）；父打回（`reject`，委派回到 active）时自动重开子任务让子返工（`onReactivated`）——两钩子在 diy2 组合根注入。
  - UI：任务页区域菜单对未关闭的子任务也给「关闭任务」；历史区 / 侧栏行内也给子任务的开关入口（只有 pin 仍藏）。
- **读口有便利聚合 `delegation.pending`**：一次看全父任务的委派待办（每条委派 + 最新回执 + 待处理回执 + `nextActions` 动作提示：`approve` / `reject` / `authorizeMerge` / `reclaim` + `nextActionText` 一句话）；它是纯读的便利视图，**不替代** `list` / `inbox` / `events`（原始读口保留）。

## 反例（写错格子）

- 把步骤拆成多条 workitem —— 步骤进批次的 `plan`，WorkItem只放「做完能被验收的产出」。
- 在WorkItem上写 plan / todos —— 这些只属于批次。
- 恢复 `memo`（记事本）—— 2026-12-22 已删：决策 / 踩坑 / 进度一律写 `journal`。
- bot 把WorkItem直接标 `closed`（WorkItem状态只有 open/done；关闭走验收收批：自动挡 `batch action=accept`，人参与挡人点）。
- 恢复 `batch_id` / 批次标签 / 待选池 / 单条焦点 / owner / `prep` / `active` / `start` / `batch.type`（批次类型）/ `flow.steps` 打勾态 —— 已退役，想回来先问人。
