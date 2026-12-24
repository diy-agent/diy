---
desc: 需求与批次用法：需求必属某批；批状态按内容派生（未开始 / 进行中 / 待验收 / 已收）；bot 标 done、人点验收；plan / todos 是 bot 内部记录（日志写 journal）
updated: 2026-12-24
---

## 两层，一句话各自管什么

- **需求（requirement）= 一句能被验收的需求**：`requirement`（全文，唯一的名字）+ `status`：`open`（没做完）/ `done`（**bot 标注完成**）/ `closed`（**人验收后**）+ 来源。步骤 / 做法 / 验收口径**不写在需求上**。
- **批次（batch）= 这批是怎么回事**：`title` / `flow`（**只记当前阶段**：`{ current: stageId | '__assess__' | null }`）/ `status`（派生）/ `requirements`（有序 = 做的顺序）/ `plan`（做法；验收场景、跨条约束也写成这里的「验收：」/「约束：」段）/ `todos` / `git`（现场列表，每项 `{worktree, branch, pr}`，可多条） / `notes`（人的修改要求，未收掉会挡验收） / `updatedAt`。
- **需求必属某一批**：没有「待选池」。**建批与需求分开**（2026-12-20 用户裁）：新批先 `batch({ action: "create", title })` 显式建，再 `requirement_upsert({ batch, items })`（`batch` 新建必填；**不再自动建批**）。

## done 的判据（2026-12-23 用户裁）

- 需求是**用户要的结果**（结果导向），不是过程：设计稿 / 计划 / check / PR 都不是需求，不写进需求 / 批次。
- 需求只有**开发活动层**的 done：**worktree 里功能做完（测试过、开 PR 交 review）就算 done**（`requirement_upsert` 标 `"done"`）。
- review / 合入 main / 上线 / 人「验收」是**流程维度**的事，不改变需求状态（人点验收才 `closed`）。
- **流程维度 → task 级 flow + 批的 `current`**（2026-12-24 批 24 改版）：工作流挂 **task**（`work_tasks.flow_id`；`null` = 普通聊天 / 未启用工作）；
  全局配置是**两层目录** `<home>/flow/index.json`（工作形式 workForms + flow 顺序）+ `<home>/flow/specs/<flowId>/flow.json`（flow 定义）；
  批的 `work_batches.flow` **只记当前阶段** `current`（不再存步骤打勾）；**current 没走完（非 null）会挡住验收**（第三道闸）。
  阶段动作 / 换流 / 模板改版记到 append-only 表 `work_flow_events`（只作历史，不作闸门）。

## 批次状态（按内容派生，2026-12-20 用户裁）

2026-12-20 前是三态手工（prep / active / closed）且「同一任务最多一条 active」（唯一索引）。实测它把「正在做」和「人验收的槽位」混成一件事：人验收是异步的（没 rebuild / 忘了 / 先干别的），待验收的批占着槽位，下一批 start 不了；真实工作本来就是跨批交错的。**现在没有「唯一进行中」槽位**，状态由内容算：

- `not_started`（未开始）—— 未关闭 + 批里还没有需求；
- `in_progress`（进行中）—— 未关闭 + 还有需求是 `open` **或 flow 没走完**（**多条批可同时进行中**）；
- `awaiting_accept`（待验收）—— 未关闭 + 批内需求全 `done` **且 flow 走完**（无 flow 的批只看需求）；
- `closed`（已收）—— `closed_at` 非空（验收结束，或取消；取消的批可以 `restore` 恢复）。

落库只有 `closed` / `open`（`closed_at` 决定）；没有 `start` 动作、没有 `status` 写字段。未关闭的批按 `updatedAt`（写批 / 批内需求变更都会触碰）倒序排 —— 卡片上直接写「最后更新」相对时间（1m / 1d 那种，与任务列表同一个格式器）；2026-12-21 去掉了「最近在做」焦点标签。

## 工具面（`requirement_*`，多值）

- `batch({ action: "create", title })`：**显式建批**（新建的批是 `not_started`）。
- `requirement_upsert({ batch, items })`：新建 / 修改，一次多条；**新建必须给 `batch`**（不给就报错，指路 `batch create`）；改已有需求（给了 `id`）可省 `batch`；做完一条**立刻**把它的 `status` 标 `"done"`（可一次多条）。
- `requirement_get({ ids? | batch? })` / `requirement_list({ batch?, status? })`：查询也能一次多条 / 按批取。
- `requirement_drop({ ids, reason })`：一次删多条（从所在批移走 + journal 记原因）。
- `batch({ action })`：`create` / `update` / `advance`（推进当前阶段 → 下一阶段；末阶段 → 走完 `null`）/ `skip`（这步不做 → 下一阶段）/ `reject`（**打回**到更早阶段：`to` 必填，可带 `reason`）/ `assess`（待评估 → 选一个阶段：`to` 必填）/ `reply`（给人提的修改要求盖章）/ `close`（取消）/ `restore`（恢复取消的批）。
  - 没有 `type` 了（批 24 退役批次类型）：任务启用工作（`task.flow_id` 非空）才有 flow；普通聊天不显示账本、**不能建批**（`create` 会报错指路让用户启用工作）。
  - 新批 `create` 的 `current` = 这条 flow 的第一个阶段；回包带 `flow.steps`（`state: done/current/pending`）与 `flow.current` / `flow.assess`。
  - `advance` / `skip` 只推当前阶段（不能跳步；要回到更早阶段用 `reject`）；待评估（换流 / 模板改版后）先 `assess` 选阶段。
  - `reject` 只能**往回**（`to` 必须是当前阶段**之前**的；已走完时任意阶段），把 `current` 设回 `to` 并记一条执行事件（`reason` / `by`）—— **需求状态不动**。批卡从执行事件里派生「上次打回」行。
  - 每次动作都追加一行 `work_flow_events`（`advance/skip/reject/assess/switch`），只作历史回看 / 上下文参考，**不作闸门 / 不算勾选**。
- **没有 `accept`**：验收是人点的（RPC `batches.accept` / `requirements.acceptBatch`）。
- **没有 `start`**：状态是派生的，不用手工开始。

## 勾选与验收（2026-12-17 用户：全 AI 负责）

- **需求勾选只有 bot / AI 能做**：人界面**没有打勾 / 勾选按钮**；人只写修改要求（`notes`）和点「验收」。
- 人写错的修改要求 / 作废的可以**删掉**（修改要求行上的删除按钮 / RPC `batches.removeNote`）：删掉后不再挡验收（2026-12-20）。
- bot 没标 `done` = 人无法验收 = 活没交付；不要没标 `done` 就说「等你验收」。
- 任何未关闭的批都能直接验收：需求全 done + 修改要求全收掉即可。

1. 批里**需求全部标成 `done`**（bot 标注的完成）；
2. 人的修改要求全部收掉（`notes` 里还有 `todo` / `check` 会被拒）；
3. 有 flow 的批：**`current === null`**（走完；不做的阶段用 `skip` 跳过）—— 待评估 `__assess__` / 还有当前阶段都挡验收；无 flow 的批跳过；
4. 人点验收 → `requirements` 里还 open 的 `done` 一次全关成 `closed`、这批 `closed`。

`todos` 不挡验收（它只是 bot 的内部记录）；`plan` / `todos` 不是给验收看的。要记的决策 / 踩坑 / 里程碑 / 进度写 `journal`（`memo` 字段 2026-12-22 已删，与 journal 重复）。

## 工作形式 + 工作流（2026-12-24 批 24 定稿 v2）

- **两层全局配置（目录真源）**：`<home>/flow/index.json`（`workForms[{id,name}]` + `flows` 顺序）+ `<home>/flow/specs/<flowId>/flow.json`（`id/name/formId/builtin?/archived?/steps`）；
  旧 `<home>/flows.json` 首次读自动拆成目录（`scopes→workForms`、`scope→formId`、`types` 丢弃），留 `flows.json.bak`。
  内置示范 flow `dev`（需求开发：开发→自审→review→PR→合入）/ `bug`（bug 修复：复现→修复→回归验证→review/PR→合入）；flow **可归档不可删**（`archived`，归档后不可新选、旧批仍可解析）；内置可恢复默认。
- **项目选工作形式**（`work_projects.work_form_id`）：换形式时，其下已启用工作且 flow 不属于新形式的任务 → **拒绝并列出任务**。新建项目缺省 = 第一个工作形式。
- **task 级工作流**（`work_tasks.flow_id`，null = 普通聊天）：显式「启用工作」选一条（只能选项目形式下、未归档的流）；「关闭工作」= 置 null（账本隐藏不删）；**换流**把未收批 `current` 置 `__assess__`、记 switch 事件（不清事件；已收 / 已取消批不动）。
- **批的 flow 只记当前阶段**：`work_batches.flow = { current: stageId | "__assess__" | null }`（`null` = 走完）；视图 `batchFlowView(catalog, taskFlowId, batch.flow, events?)` 按 current 位置推每步 `state: done | current | pending`（事件里补 `at` / `skipped` / 最近 `reject`）。
- **模板改版**（`flows.saveFlow` / `resetFlow`）：只改标题 / 提示 → 在办批保留 `current`；**增删 / 重排 / 换阶段 ID** → 绑这条流的任务在办批置 `__assess__`（记 switch 事件，reason「模板阶段变更」）。
- **界面**（自有 UI，不另建工作台）：任务页左栏顶部「工作流条」= 当前工作流 + 顶部**阶段条**（点阶段按 `current` 筛批）+ 切换工作流 / 关闭工作；普通聊天只显示「启用工作」、不显示账本、不能建批（旧无 flow 批隐藏、库保留）；
  批卡去批次类型下拉、显示「flow N/M · 当前 X」+ 步骤（`✓` done / `→` 当前 / `–` 跳过 / `○` 未到）+ 推进 / 跳过 / 打回（有更早阶段时）/ 评估（待评估时）+ 上次打回行；设置页「工作形式与工作流」两级管理。
- **上下文 / 提醒**：`vars.batches[批号].flow` 带 `{ id, name, form?, steps[{id,title,state,hint?,at?,skipped?}], current, assess, done, reject? }`，`status` 接 flow（没走完 → 进行中）；提醒 hint 有 flow 没走完时点名当前阶段（去 `batch action=advance`）。
- **依赖层次**：形状 + 纯判据 → `@diy-agent/protocol/src/flows.ts`（`FlowCatalog / batchFlowView / transitionFlow / flowGateError / rejectTargets / assessTargets`）；存储 / 闸门 / 事件 → `@diy-agent/work/store`（`moveBatchFlow / appendFlowEvent / listFlowEvents`）；目录读写 → `@diy-agent/diy2-runtime`；宿主端口 → `@diy-agent/work-contracts`；UI 只依赖 `protocol` + `chat-transport-rpc`。
- **迁移 144-task-flow**：加 `work_projects.work_form_id` / `work_tasks.flow_id` / `work_flow_events`（append-only 触发器）/ `work_backfill`；启动回填（`backfillFlowTaskLevel`，幂等标记 `flow-task-level`）：项目 form 默认第一个形式、任务 `flow_id` 取最近非 chat 批的 type 映射、批旧打勾态 → `current`（异流在办批 `__assess__`）、普通聊天任务的批 flow 置 null、删 `work_batches.type` 列。
- RPC：`flows.list / saveWorkForm / removeWorkForm / saveFlow(formId) / archiveFlow / unarchiveFlow / resetFlow`；`batches.advance / skip / assess / reject(to, reason?) / events`；`tasks.update flowId`；`projects.create/update workFormId`。旧 `flows.saveType / removeType / removeFlow` 已退役。

## 取消（close）与恢复（restore）

- `close` = 取消这批：**未关闭的批都能取消**；只打 `closed_at`，**成员留在批上不动**（不挪去别的批、不删、不关需求）。
- `restore`（RPC `batches.restore`）= 恢复取消的批：清掉 `closed_at`（回到未关闭，状态按内容再派生），成员原样还在。
- `requirement_drop` 才是真删（并落 journal 说明原因）。

## vars（上下文）

- `vars.batches`：**未关闭批次**的 **map**（key = 批号；`status` 是派生三态 `not_started` / `in_progress` / `awaiting_accept`）—— 每个批是一个动态单元（`batches['1']`），改哪批发哪一条增量。
- `vars.requirements`：只剩 `counts`（open / done / closed）+ `hint`；全量需求在 `batches` 里。

## 任务数据在哪看（2026-12-20）

- 任务数据只有一份：库里 `work_tasks` 行（2026-12-21 删了 `task.md` 导出物 + `summary` / `body` 两列；存量 `task.md` 首次启动时清掉）。
- 界面：需求视图的「源码」面板有三个 tab —— `存储`（work_requirements / work_batches 原样）/ `任务`（work_tasks 那一行）/ `上下文`（注入 system 的 YAML）。

## 界面刷新（2026-12-20）

- 账本界面**不轮询**：服务端在 store 写钩子上广播房间事件 `ledger.changed`（30ms 合并同一 tick 的多次写），
  界面 `useLedgerChange` 收到（或重连 `ready`）就重拉 `requirements.list` / `batches.list`；本机写操作也立刻重拉一次。

## 反例（写错格子）

- 把步骤拆成多条 requirement —— 步骤进批次的 `plan`，需求只放「做完能被验收的产出」。
- 在需求上写 plan / todos —— 这些只属于批次。
- 恢复 `memo`（记事本）—— 2026-12-22 已删：决策 / 踩坑 / 进度一律写 `journal`。
- bot 把需求标 `closed`（关闭权在人）、或调 `accept` —— 验收只能人点。
- 恢复 `batch_id` / 批次标签 / 待选池 / 单条焦点 / owner / `prep` / `active` / `start` / `batch.type`（批次类型）/ `flow.steps` 打勾态 —— 已退役，想回来先问人。
