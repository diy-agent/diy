> 状态：候选 · 2026-12-27 · 批 11 / u43 设计（task bot 收敛）
>
> 拍板人：需求管理 #225（用户 2026-12-27 授权「你直接决定做吧，不用找我确认」）。
> 上游：`docs/plans/2026-12-27-bot-first-architecture.md` §11.1 第 5 步、`docs/plans/2026-12-27-worker-lease.md`（u42 已落：worker 租约 + 委派切流）。

# task bot 收敛（批 11 / u43）

## 0. 一句话

**Work（work_tasks）不再有自己的 bot / 聊天房**：工作对话统一到 **dir bot 房**（原 project 房，1 dir bot = 1 房 = 1 会话）；Work 变成**白板页**（目标账本 + 日志 + 产物 + 历史对话只读）；`Work.ownerBotId` = 所属 dir bot；per-Work 覆盖（指令 / 模型）落在 `work_tasks` 三列上。

## 1. 为什么 / 目标

- 现状：一个 task = work_tasks 行 + 一个 task bot（agent_bots.type='task'）+ 一间 task 房（对话 + 账本）。task bot 与 dir bot（project bot）跑同一套 entity-runtime，差异只是「task 房才有账本工具 / 上下文」。
- 目标模型（§11）：Bot 只分 `entity`（dir bot）与 `worker`；Work 是白板、ownerBotId 指向 dir bot；task bot / task room 是过渡态，u43 收敛掉。

## 2. 现状盘点（2026-12-27，生产库）

- `work_tasks` 223（open 23 / closed 200）；`owner_bot_id` 219 = task bot、4 NULL；`project_id` 全有；11 个 project 都有 dir bot（`entity_kind='dir'`、`domain_id = projectId`）。
- task bots 223（`type='task'`，`origin` NULL）：全部有 `model_key`（模型粘性拷贝）、113 有 `reasoning_effort`、223 有 `instructions`（3 种默认文案，非用户定制）。
- `chat_entries` 269k（task 房 258k+）；`agent_session_state` 1 bot 1 行（**1 bot = 1 会话**，本步不做多 Session）。
- 17 条 `work_delegations` 全 `settled`（无活跃旧委派依赖 task 房）。
- 代码侧 `'task'` 分支：`apps/diy/server/app.ts` 20 处、`entity-runtime/src/db.ts` 7 处、`pages.tsx` 4、`useChatDialogs.tsx` 4。

## 3. 决定

### 3.1 数据（migration `150-task-bot-convergence`，幂等）

1. `work_tasks.owner_bot_id` → 所属 project 的 dir bot（`agent_bots.entity_kind='dir' AND domain_id = work_tasks.project_id`）；全部回填。
2. `work_tasks` 加三列（可空 = 继承 dir bot）：
   - `model_key TEXT` ← 回填自原 task bot 的 `model_key`（保留模型粘性）
   - `reasoning_effort TEXT` ← 回填自原 task bot
   - `instructions TEXT` ← 不回填（原值都是类型默认文案）
3. task bots 归档：`agent_bots.type='task'` 且 `deleted_at IS NULL` → `deleted_at = now`（**软删，不物理删**）。
   - 保留：agent_bots 行、`agent_session_state` / `agent_session_messages`、`chat_entries`、`sessions/<chat>__<bot>.jsonl`（只读历史）。
4. 回滚：恢复 `deleted_at=NULL` 即可让旧 task 房（绝大多数）重新可对话；`owner_bot_id` 旧值可在回滚说明里按迁移前备份恢复。

### 3.2 房间 / 会话模型

5. **listChats 不再派生 task 房**：只派生 dir bot 房（Chat.type 保持 `'project'`，语义 = dir bot 房）+ 内置房（页面助手）+（worker session 不进 listChats，现状）。
6. **新 Work 不建 bot / 不建聊天房**：`tasks.create` 只写 `work_tasks` 行（编号、title、projectId、`owner_bot_id = project 的 dir bot`、`model_key = NULL`）；不再 `ensureBot('task')` / `saveChat` / `botOf`。
7. **旧 task 房只读**：`chatOf(taskId)` 不再解析旧 task bot（返回 undefined）；旧消息按 `chat_entries.chat_id = taskId` 只读（Work 页「历史对话」）。
8. **dir bot 房 = 唯一工作对话**（1 dir bot = 1 房 = 1 会话，沿用现机制）。

### 3.3 聚焦 Work（dir bot 会话的「当前 Work」）

9. dir bot 房有「聚焦 Work」状态 `focusWorkId`（chat 级 KV，存库：新表 `chat_focus_work(chat_id PK, work_id, at)` 或复用 kv；随会话持久化）。
   - 设置：Work 页「在对话里打开」→ 设 focus + 跳 dir bot 房；或在 dir bot 房发一条带 Work 引用（`ref:task:<id>` 现行引用）的消息 → 本轮起 focus 切到该 Work。
   - 清除：focus 的 Work 被删 / 手动「清除聚焦」/ 切到另一个 Work。
10. **聚焦时上下文**（dir bot 房）：
    - 新增 `vars.work`：`{ id, number, title, status, projectId, ownerBotId, modelKey?, reasoningEffort?, instructions? }`；
    - `vars.workItems` / `vars.batches` 账本树：按**聚焦 Work id** 取（现 task 房同款 provider，key 换 work id）；
    - `instructions` 覆盖：聚焦 Work 的 `instructions` 非空时，system 追加一段「Work 级指令（覆盖 owner 默认）」并标明优先于 dir bot instructions。
11. **聚焦时工具**（dir bot 房）：`workitem_*` / `batch` / `journal` / `work_artifact` / `worker_lease_*` 全部可用，宿主 `taskId / workId` = 当前聚焦 Work。
    - 没有聚焦 Work 时调用这些工具 → 返回可读错误（提示先在 Work 页「在对话里打开」或在消息里引用 Work）。
12. **委派适配**：`delegation.delegate` / `tasks.spawn` 的 `parentTaskId` 仍是 Work id；`spawnDelegatedChild` 不再 `requireBot(parentTaskId)`（Work 没房没 bot 了）→ 改为 `store.taskOf(parentTaskId)` 校验 + `parentBotId = Work.owner_bot_id`（dir bot）；`parentWorkItemId` 必填（PR-B 已有）。
    - `delegation` 服务其余逻辑（pending / inbox / report / approve / reject / authorizeMerge / reclaim）零改动。
13. **per-Work 覆盖的模型**：v1 **不做 per-turn 模型切换**（会话模型 = dir bot 的 `model_key`，在 dir bot 房用现有 `chat.setModel` 改）；`work_tasks.model_key / reasoning_effort` 落库、Work 页可看可改，供后续（per-turn 覆盖 / worker 继承）使用。

### 3.4 UI（全部接通，最后 lab 给人看）

14. **侧栏**（`entity-chat/src/nav/*`）：
    - 项目行 = dir bot 房（点击进项目页 = 对话，现状）；项目树下原来的「未关闭任务」行改为 **Work 行**（点击进 Work 页，不是聊天房）；「＋新建」= 建 Work。
    - 「历史」区（已关闭任务）→ 同样进 Work 页。
    - 「置顶」只对房（dir bot 房 / 页面助手）生效；Work 的 pin 语义退场（Work 页内可显示状态）。
15. **Work 页**（新 page type `work`；地址 `/work/<taskId>`；旧 `/chat/<taskId>` 重定向）：
    - 顶栏：`#号 + title`、状态（open/closed）、owner（dir bot 名）、所属项目；
    - 左：**目标**（`WorkItemBoardView` 账本 —— 现有组件，仍可写）；
    - 中：Work 概览（工作流 / 审批挡 / 批次动作照旧）+ **「在对话里打开」**按钮（设 focus + 跳 dir bot 房）+ **历史对话**（旧 task 房 `chat_entries` 只读，按时间倒序分页）；
    - 下：诊断（journal / 产物 / 事件 —— 现有视图）。
    - Work 页的数据面走现有 RPC（`workItems.*` / `batches.*` / `journal.*` / `links.*` 等，入参是 taskId = workId，不动）。
16. **dir bot 房（项目页）**：加一条「当前聚焦 Work」条（`#号 标题` + 点开 Work 页 + 清除）；对话 / 项目信息照旧。
17. **引用**：`ref:task:<id>` 仍指向该 id，但解析后跳 **Work 页**（不再有 task 聊天房）；有 Work 引用的消息点击 → 打开 Work 页。

### 3.5 明确不做（本步）

- 多 Session / `session.work_id` / Work ↔ Session 多对多（架构 §6 的 Session 实体化）：后续。
- 不做 per-turn 模型按 Work 切换；不做 FlowRun 实体化。
- 不改 `work_tasks` 既有字段语义（status / approval_mode / flow_id 等照旧）。
- 不改 worker 租约 / worker Session 机制（u42 已落）。

## 4. 验收（逐条）

1. `./sha.sh check all` 0 error；单测含：迁移 150 幂等 / owner_bot_id 回填 / task bots 软删 / listChats 不含 task / tasks.create 不建 bot 房 / 聚焦 Work 上下文与工具绑定 / 无聚焦报错 / spawn 委派用 owner dir bot / Work 页历史对话只读。
2. 迁移演练：`node scripts/check-migration-rehearsal.mjs` 通过（prod 副本上跑 150）。
3. `./sha.sh build prod` → 版本串非 dirty。
4. **UI lab**：`./sha.sh lab --app diy` 起 lab（数据拷自生产）→ 人看：侧栏项目树（dir bot 房 + Work 行）、Work 页（目标/概览/在对话里打开/历史对话）、dir bot 房（聚焦条 + 对话）、旧 `/chat/<taskId>` 重定向；console 0 error、主壳 1200/1280 无横向溢出。
5. 上线后核验（人重启后）：对齐 / 功能（旧 task 房消息可读、Work 页可开、dir bot 房对话可用）/ 体检 / 诊断。

## 5. 实现拆分建议（一个任务、可分 PR）

- **PR-A（数据 + 服务）**：migration 150 + entity-runtime Store（owner/dir bot、focus KV、listChats、chatOf）+ 上下文 / 工具 / delegation 适配 + 单测。
- **PR-B（UI）**：Work 页 + 侧栏 + 聚焦条 + 重定向 + 历史对话只读 + lab 验证。
- 每个 PR 带 changeset（改到的 publish-target：`@diy-agent/entity-runtime`、`@diy-agent/protocol`（如新增 focus RPC）、`@diy-agent/entity-chat`、`@diy-agent/diy`、`@diy-agent/app-diy` 等——按实际改动包列，别列 ignored 包）。
