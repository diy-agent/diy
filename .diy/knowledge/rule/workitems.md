---
desc: WorkItem 账本用法（2026-12-28 批退役 + u74 Work 级验收 + u80 去聚焦 / u81 活动时间 + 2026-12-30 u4 命名统一 Work + #278 优先级 + #281 Work 模型收敛 + #311 入库必设优先级 / Work 使用方式与跨 Work 归并）：WorkItem 直接挂 Work（无批）；open/done/closed；bot 标 done、人对 Work 级验收/打回；flow 游标在 Work 级；唯一账本上下文 vars.works（进行中 Work 自动挂，全部平权）；Work 级工具一律显式传 workId；priority 必填挂在 WorkItem（bot 自判、人可改），Work 优先级 = WorkItems 最大优先级投影；一个 Work = 一个完整需求单元，零碎需求归并 / 跨 Work 移动（workItems.move RPC）
updated: 2026-12-31
---

## 一句话

**WorkItem 直接挂 Work（`work_items.work_id`）；没有「批（work_batches）」了。** 状态三态：`open`（未做）/ `done`（**bot 标完成**）/ `closed`（**验收过**）。验收 / 打回是 **Work 级**（2026-12-28 u74：不是 WorkItem 级）—— 人参与挡由人对 Work 验收/打回；自动挡由 flow-loop 自动收 done + 归档完成 Work。

## Work 的使用方式（2026-12-31 Work #311）

- **一个 Work = 一个完整需求的单元**（一摊可验收的完整需求），不是「一条零碎诉求一个 Work」。零碎需求先进最相近的已有 Work 的账本（一条 WorkItem）。
- **需求随时可能归并 / 重组**：写码前、讨论中、发现重复或同主题时，把零碎 WorkItem 移到更合适的 Work（搬完在原 / 目标 Work 各记一条 journal）；空掉 / 脱离原需求的 Work 可以关掉，别让同一件事散在多张 Work 里。
- **跨 Work 移动能力**：RPC `workItems.move({ id, workItemId, toWorkId })`（agent 在 `run_code` 里调 `api.workItems.move`；原 `workitem_move` 工具已撤 —— #327 工具治理）。**同项目内**移动（目标 Work 已归档 / 跨项目被拒；源 / 目标存在性与这一校验在 store 层统一做；整段在事务里）。目标 Work 重新分配 `id` / 号（`u<n>` / `#n`）与 `seq`（号只在 Work 内唯一且不回收），正文 / 状态 / 优先级 / 交付 / 回执与挂在它名下的产物（`work_artifacts`）一起搬；历史 `work_journal` / `work_events` 引用保持原 Work（已发生的事实不跟着改名）。
- **新建 Work 时**（`works.create` / 界面「新建任务」）：标题是这摊完整需求的名字；`workItems` 至少 1 条且**每条必须带 `priority`**（P0-P3）。界面对话框里一行一条：`P0-P3` + 空格 + 内容（例：`P1 修导航聚焦`）。
- **dbot 视角**：在已有 Work 里添零碎需求前先想「它是不是该归到已有 Work」；跨 Work 找错家了用 `api.workItems.move` 搬过去，别新建一张 Work。

## 数据模型

- **Work**（`work_works`）：`flow_id`（选的工作流；null = 普通态）+ `flow_current`（阶段 id ｜ `__assess__` ｜ null = 走完 / 无 flow）+ `approval_mode`；**没有** `model_key` / `reasoning_effort` / `instructions`（Work 级覆盖三列 2026-12-28 删，无实际作用）。
- **WorkItem**（`work_items`）：`work_id` / `id`（`u3`）/ `number`（`#3`）/ `workitem`（全文，唯一的名字）/ `status` / `seq` / `assignee_bot_id` / `deliverable` / `receipt` / `priority`。**只有一级**（没有父子）；不记 plan / todos / notes。
- **优先级（2026-12-30 Work #278）**：`work_items.priority` = `P0`（最高）/ `P1` / `P2` / `P3` / `NULL`（未设，**没有默认值**；迁移 161 加列）。
  - **Work 的优先级 = 它全部 WorkItem 的最大优先级投影**（P0 最高）—— **不落列**，实时算（同 `lastActivityAt` 是只读投影）：`works.list` 的 `priority` / `workItems.boards` 的 `priority` / `vars.works` 条目的 `priority` 同一份口径；所有 WorkItem 都未设时不出这个键。
  - 写入：**入库必设优先级**（2026-12-31 Work #311 用户裁）—— agent `workitem_upsert` **新建必填** `priority`（P0-P3；bot 按影响面 / 紧急度 / 阻塞关系自行判断），不能清成 `null`（被拒）；`works.create` 的每条 WorkItem 必带 `priority`；人界面 `workItems.setPriority` 可随时修改（`null` = 清除）。worker 不能改。存量未设的 open WorkItem 由 bot 逐条补（#311 u2）。
- **批（`work_batches`）整张表已删**（迁移 `151-retire-batches`）：`title` / `workItems` 顺序 / `plan` / `todos` / `git` / `notes` / `closed_at` 全消失；人的意见走对话。
- **`work_events`**（迁移 162，Work #281）：统一 Work 级事件（append-only）——执行者变更（**v3 只写 `executor_changed`**（data: from/to/reason）；旧 `worker_assigned`/`worker_released`/`worker_expired`/`worker_revoked` 不迁移、读侧别名兼容 `isExecutorEventKind`）、评审回执与指令（`review-request`/`blocked`/`settled`/`failed`/`stopped`/`merged`/`review-approved`/`reject`/`merge-authorized`/`reclaimed`）、工作流阶段（`flow.advance`/`flow.skip`/`flow.reject`/`flow.assess`/`flow.switch`）。旧 `work_flow_events` / `work_delegation_events` 已并进来。
- **执行者（2026-12-30 执行者建模 v3 / Work #305，2026-12-31 重做合并 worker_session_id）：executor = `worker_bot_id ?? owner_bot_id`**（不增列 / 不迁移，**无「未分配」态**）。不再有 worker 生命周期对外状态机（active/released/expired/revoked、心跳 / TTL / reclaim 已删）——**谁负责 = executor；在不在跑 = 该 bot 会话 activity（running/queued）；交付 = WorkItem done / review_state**。`work_works` 保留 `worker_bot_id` / `fencing_token` / `review_state` / `review_request_id` / `review_revision`；**`worker_session_id` 已删列（迁移 165）**——bot 是单 session 的，session 由执行者 bot 反查 `agent_bots.domain_id`（1:1；`executor_changed` 事件只带 from/to botId，不带 session）；老库的 `worker_status` / `worker_heartbeat_at` / `worker_expires_at` 等列不读不写；`fencing_token` 留内部写保护（换人 +1，旧 token 的 `work_worker_write` 被拒）；**换执行者仅 owner / 人 / Work 归档可触发**（worker 只能报完成 review-request，不能换自己）。**没有 `work_worker_leases` / `work_delegations` 表，也没有「委派（delegation）」概念**。RPC：`works.spawn`（派 / 换 worker + 投首条说明）、`works.worker.{assign,list,write}`（assign 是换人底层 RPC）、`works.events`、`works.report`、`works.review{Approve,Reject,AuthorizeMerge,Reclaim,Inbox,Wait,Pending}`；agent 工具只留 `work_worker_write`（交付；heartbeat/release/revoke/assign 工具已撤）。旧 `workerLeases.*` / `delegation.*` / `worker_lease_*` 已删除（直接切，无别名）。

## 谁干什么

- **建 Work 必须带 WorkItem**（2026-12-30 用户裁）：`works.create` 的 `workItems` **必填（至少 1 条，每条 `{ workitem, priority }`）**—— 建 Work 时一起建出 open 状态的 WorkItem；空 Work 不许建（`work/workitems-required`）。理由：auto 挡下 bot 一次 `workitem_upsert` 能把条目直接建成 done → 自动挡当场验收归档，新建的 Work 人还没看到就进历史了。
- **WorkItem 勾选只有 bot / AI 能做**：每做完一条立刻 `workitem_upsert` 标 `status: "done"`；**人界面没有打勾按钮**。
- **人做两个动作（Work 级，不是 WorkItem 级）**：
  - **验收**（`works.accept`）：done WorkItem 全→`closed` + Work 归档（status=closed / closedAt / 清 pin）；前置 = 无 open WorkItem、flow 走完（无 flow 或 current=null）、无在办执行者（**在办 = Work open 且（执行者会话 activity running/queued 或 review_state=pending）**，不能写成 worker_bot_id 非空）；归档会触发换执行者：执行者回 owner（清 worker_bot_id；fencing token +1；executor_changed reason=Work 归档）；
  - **打回**（`works.reject`，可带 reason）：done WorkItem 全退回 `open`（Work 保持 open），原因写 journal（decision）。
- **自动挡不再「WorkItem 全 done 就自动关 Work」**（2026-12-30 用户裁）：关 Work 必须**单独调 work 级接口** `works.accept({ id, note })` —— `note` 是一段**结案描述**，落 `work_events`（kind=`settled`，data.note）+ journal。auto 挡下 bot 可调（操作者来自 RPC header：`{ kind: 'bot', id: botId }`，不用等人）；human 挡只收 human。原 autoAccept 调度器已删（不自动收 done 条目）。
- **新建 WorkItem 不能直接建成 done**（`workitem_upsert` 新建时必须 open，`workitem/new-must-be-open`）—— 先建 open，做完再标 done。
- `workitem_upsert` / `workitem_get` / `workitem_list` / `workitem_drop`：**没有 `batch` 参数**；新建直接挂 Work；**新建必带 `priority`（P0-P3）**；跨 Work 归并走 `api.workItems.move`（worker 不能移动）。
- **done 的判据（2026-12-23 用户裁）**：开发活动完成（worktree 里功能做完、测试过、开 PR 交 review）就算 done；review / 合入 / 上线是流程层（flow），不改 WorkItem 状态。
- **调查不是目的**：「调查 X 能不能优化」问题没解决（没落地 / 没有可验证依据证明无解）不标 `done`。

## flow（可选，Work 级）

> ⚠ **2026-12-30 起 flow / flow-loop 暂停使用**（用户定）：flow 模块已暂停，flow-loop 已全局关闭（`~/.diy/flow/flow-loop.json`：readonly=true、notify=false、scanIntervalMs=0）。以下内容仅存档，别启用、别依赖。

- 选流在 `work_works.flow_id`（null = 普通态；选了 flow = 工作流态）。全局配置真源 `<home>/flow/`：`index.json` + `flows/<flowId>/flow.json` + `specs/<specId>/spec.json` + `settings.json`（`approvalMode` 缺省 auto）。
- **游标只记当前阶段**：`work_works.flow_current` = 阶段 id ｜ `__assess__`（待评估）｜ `null`（走完）。视图 `flowView(catalog, taskFlowId, flowCurrent, events?)` 按 current 位置推每步 `state: done | current | pending`（事件里补 `at` / `skipped` / 最近 `reject`）。
- **阶段动作**（RPC `flows.advance / skip / assess / reject / events`；原 `flow_move` 工具已撤 #327，agent 用 `api.flows.advance({ id })`（操作者来自 RPC header））：
  - `advance` 推进到下一阶段（末阶段 → null）；`skip` 跳过当前阶段；
  - `reject` 打回到更早阶段（`to` 必填，只能往回；已走完可选任一阶段；`reason` 可带）；
  - `assess` 待评估 → 选一个阶段（`to` 必填）。
  - 每次动作改 `flow_current` + 追加一条 `work_events`（kind 前缀 `flow.`；只追加历史，不作闸门）。
- **换流 / 启用流**（`works.update flowId` 变到非 null）：`flow_current = '__assess__'` + 记 `switch` 事件；退回普通态（flowId → null）不动 `flow_current`。
- **模板改版**（`flows.saveFlow` / `resetFlow`）：绑该流且当前阶段已不在新模板里的 Work → `__assess__` + switch 事件（reason「模板阶段已失效」）；只改标题 / 提示不影响游标。
- **Work 级验收绑 flow**：flow 走完（current=null 或无 flow）才能验收 Work（同 flowGateError）。
- **审批挡**（`work_works.approval_mode` = `auto`/`human`/null 跟随全局；全局 `<home>/flow/settings.json` 缺省 auto）：`auto` 自动挡允许 bot 调验收 + flow-loop 自动挡（只读关 + 开关开 + 授权内：收 done 条目 + 归档完成 Work）；`human` 人参与挡只允许人点 Work 级验收/打回。

## 上下文

- **唯一账本上下文 = `vars.works`**（dir bot 房 / task 房；2026-12-28 u74）：**进行中（open）Work 的 map**（key = Work 号）—— 每 Work 带 `id` / `title` / `priority?`（Work 级 = WorkItems 最大优先级投影；未定级不出键）/ `approvalMode` / `flow?` / `items?`（只列未 closed 的 WorkItem：`- [open|done] [P0 ]#号 首行 (id)` —— 设了优先级的在 # 号前多一个 `P0`~`P3`；超 40 行 / 4KB 退化成 counts+note）/ `counts{open,done,closed}` / `hint?`（B 档提醒，挂在该 Work 条目自己身上）。
  - **没有「聚焦 Work」**（2026-12-28 u80 取消 `works.focus` / `chat_focus_work` 读写口 / `focused` 标志）：全部 open Work 平权，工具一律**显式传 `workId`**（= 条目里的 `id`）；
  - **归档（closed）的 Work 整项不在 map 里**（归档 = 不再进 context）；
  - MAP_SECTIONS 按 work key 拆增量单元（改哪只只发那条）。
- 提醒文案（`workItems-remind.ts`）三档（A prompt / B envelope / C tool）照旧；提醒里的动作是 `workitem_upsert` 标 done、`api.flows.advance` 推阶段；验收 / 打回归人或在自动挡由 flow-loop 完成。

## RPC

- `works.accept / reject`（Work 级；操作者来自 RPC header，human 挡只收 human）
- `works.ledger`（需求收纳台账：需求（WorkItem）↔ 任务 ↔ worktree/分支/PR 自动汇总清单）
- `workItems.list / get / text / storage / setWorkItem / setPriority / move / close / remove / artifacts`
- `flows.list / saveSpec / removeSpec / resetSpec / saveFlow / archiveFlow / unarchiveFlow / resetFlow / source / settings / saveSettings / advance / skip / assess / reject / events`
- `works.update flowId / approvalMode`；`projects.create/update workSpecId`
- **删掉**：`batches.*` 全域、`workItems.acceptBatch`。

## 界面

- **Work 页已删（`/work/<id>` 没了）**：`/work/<id>` 与 `ref:task` = 回到所属 dir bot 页（project 页，无聚焦副作用）；Work 显示在项目页左栏「工作」视图（Works 卡片：WorkItem 列表 + 「x 分钟前活动」= 最后活动时间 `works.list` 的 `lastActivityAt`；验收 / 打回在 Work 级——「待我处理」里对 Work 点「验收 / 打回」）。
- **Work 活动时间（u81）**：`lastActivityAt` 是只读投影（不落列、不迁移、不做门禁）—— 取该 Work 自己（`work_works.updated_at`）/ WorkItem / journal / 产物 / work_events 中最晚的时刻（`store.lastActivityAtByWork`）。
- **Work 优先级（#278）**：`priority` 同样是只读投影（`store.priorityByWork` = 该 Work 全部 WorkItems 的最大优先级）；左栏 Works 卡片头 / 「待我处理」待验收行带 Work 级徽章并按它排序（P0 → P3 → 未设），WorkItem 行带自己的徽章；目标页（`WorkItemBoardView`）与 WorkItem 详情对话框可设 / 清（`PrioritySelect`）。
- 「待我处理」= 待答提问 + 待验收的 **Work**（该 dir bot 下 WorkItem 全 done/closed 的 open Work；Work 级验收 / 打回）。
- 任务页「目标」视图：WorkItem 列表 + 工作流条（Work 级：推进 / 跳过 / 打回 / 待评估选阶段）；「源码」面板 = 存储（work_items）/ 任务（work_works 那一行）/ 上下文（vars.works 里这个 Work 的条目 YAML）。
- 账本界面不轮询：`ledger.changed` 广播 → `useLedgerChange` 重拉 `workItems.list`。

## 历史

- 2026-12-31（Work #327 工具治理）：**低频工具转 RPC** —— 删 `work_step_*`（7 个）→ `api.works.steps.*`、`flow_move` → `api.flows.*`、`workitem_move` → `api.workItems.move`；工具描述 / 参数说明 / 提醒文案压缩，工具面预算测试守账（`tool-surface-budget.test.ts`）；调研口径固化为 `./sha.sh tools-stats`（详见 `docs/tool-governance.md`）。
- 2026-12-31（Work #311）：**入库需求必设优先级**（`workitem_upsert` 新建必填 / `works.create` 每条 WorkItem 必带 / 对话框行首 `P0-P3`）+ **Work 使用方式与工作项重组**（一个 Work = 一个完整需求单元；零碎需求归并到合适 Work；新增 `workitem_move` 工具 / `workItems.move` RPC：目标 Work 重新分配 id/号/seq，两边记 journal）+ 导航栏点 bot / subbot 打开工作视图并滚动聚焦对应卡片。
- 2026-12-31（#305 重做）：**合并 worker_session_id**（迁移 165 删列）——session 由执行者 bot 反查 `agent_bots.domain_id`（1:1）；`executor_changed` 事件只带 from/to botId（不再带 fromSessionId/toSessionId）；读侧（worker 通知/stop/executorActivityOf/flow-loop-adapter/删 Work 清理/UI）统一改由 botId 反查；owner 自做无独立 worker 会话（sessionId=null）。
- 2026-12-30（#305 执行者建模 v3）：**executor = worker_bot_id ?? owner_bot_id**（无未分配态）；删 worker 生命周期状态机/心跳/TTL/reclaim，状态改派生（executor / 会话 activity / review_state）；事件只写 `executor_changed`（旧 kind 读侧别名兼容）；在办判据 = Work open 且（会话 running/queued 或 review_state=pending）；换人仅 owner/人/Work 归档触发（归档回 owner），fencing token 留内部写保护；工具收敛只留 `work_worker_write`，RPC 只留 `works.worker.{assign,list,write}`；flow-loop/UI 同步改派生读模型。
- 2026-12-30（#278）：**优先级**—— `work_items.priority`（P0 最高…P3；NULL 未设，迁移 161）；**Work 优先级 = WorkItems 最大优先级投影**（不落列；`works.list` / `workItems.boards` / `vars.works` 带出）；RPC `workItems.setPriority`；`workitem_upsert` 可带 `priority`（worker 不能改）；左栏 / 目标页 / 详情对话框显示并可设，左栏按优先级排序。
- 2026-12-30（#281 Work 模型收敛）：**Work ↔ 执行者 1:1，取消 delegation 概念，统一 work_events**（迁移 162 `work-model-collapse`）—— 删 `work_worker_leases` / `work_delegations` / `work_delegation_events` / `work_flow_events`；执行者/评审态并回 `work_works` 行；事件进 `work_events`；RPC 收敛到 `works.worker.*` / `works.events` / `works.report` / `works.review*`；`@diy-agent/delegation` 包删除；`lease.changed` 广播改 `worker.changed`。
- 2026-12-30（u4）：命名统一 Work —— 表 `work_tasks`→`work_works`，列 `task_id`→`work_id`（`work_flow_events`）、`parent_task_id`→`parent_work_id`（`work_delegation_events`），RPC 域 `tasks.*`→`works.*`（回包 `{ works }` / `{ work }`），迁移 157 `work-naming`；`ref:task` / `mention:task` / chat `type='task'` 保留（历史消息里的协议值）。

- 2026-12-28（u80 / u81 / u82）：**取消「聚焦 Work」**（删 `works.focus` RPC、chat.list 的 `focusWork` 投影、`chat_focus_work` 读写口（死表留库，不加迁移）、`ref:task` 自动聚焦、上下文 `focused` 标志与 FocusWorkBar / 聚焦入口）；**Work 活动时间**（`lastActivityAt` 投影 + Works 列表「x 分钟前活动」）；**Work 级工具一律显式传 `workId`**（workitem_* / journal / flow_move / work_artifact / work_worker_*；没有默认 / 当前 Work）。
- 2026-12-28（u74）：验收 / 打回改 **Work 级**（`works.accept / reject`，删 `workItems.accept / reject`）；flow-loop 自动挡新增完成 Work 自动 close 归档（落 journal + 房间公告）；上下文只留 `vars.works`（进行中 Work 自动挂、focused 项即聚焦 Work，归档脱开；删 `vars.workItems` / `vars.work`）。
- 2026-12-09：一级账本（父子退役）；2026-12-12 ~ 2026-12-27 曾以「批（work_batches）」为容器（plan/todos/notes/验收收批）—— **2026-12-28 整批退役**，回归 WorkItem 直接挂 Work + 人验收/打回。
- 旧 `vars.batches` / `batch` 工具 / `batches.*` RPC / `workItems.acceptBatch` / Work 级覆盖三列 / `#B2` 批号引用 —— 已删，别接回来。
