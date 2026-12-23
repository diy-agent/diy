---
desc: 需求与批次用法：需求必属某批；批状态按内容派生（未开始 / 进行中 / 待验收 / 已收）；bot 标 done、人点验收；plan / todos 是 bot 内部记录（日志写 journal）
updated: 2026-12-23
---

## 两层，一句话各自管什么

- **需求（requirement）= 一句能被验收的需求**：`requirement`（全文，唯一的名字）+ `status`：`open`（没做完）/ `done`（**bot 标注完成**）/ `closed`（**人验收后**）+ 来源。步骤 / 做法 / 验收口径**不写在需求上**。
- **批次（batch）= 这批是怎么回事**：`title` / `status`（派生）/ `requirements`（有序 = 做的顺序）/ `plan`（做法；验收场景、跨条约束也写成这里的「验收：」/「约束：」段）/ `todos` / `git`（现场列表，每项 `{worktree, branch, pr}`，可多条） / `notes`（人的修改要求，未收掉会挡验收） / `updatedAt`。
- **需求必属某一批**：没有「待选池」。**建批与需求分开**（2026-12-20 用户裁）：新批先 `batch({ action: "create", title })` 显式建，再 `requirement_upsert({ batch, items })`（`batch` 新建必填；**不再自动建批**）。

## done 的判据（2026-12-23 用户裁）

- 需求是**用户要的结果**（结果导向），不是过程：设计稿 / 计划 / check / PR 都不是需求，不写进需求 / 批次。
- 需求只有**开发活动层**的 done：**worktree 里功能做完（测试过、开 PR 交 review）就算 done**（`requirement_upsert` 标 `"done"`）。
- review / 合入 main / 上线 / 人「验收」是**流程维度**的事，不改变需求状态（人点验收才 `closed`）。
- **已知缺陷**：需求 / 批没有流程态（review 中 / 待合入 / 已上线…）—— 流程维度还没就绪，先人工管理
  （流程进度先记批的 `git` / `todos` / `journal`）；工作流还在设计中。

## 批次状态（按内容派生，2026-12-20 用户裁）

2026-12-20 前是三态手工（prep / active / closed）且「同一任务最多一条 active」（唯一索引）。实测它把「正在做」和「人验收的槽位」混成一件事：人验收是异步的（没 rebuild / 忘了 / 先干别的），待验收的批占着槽位，下一批 start 不了；真实工作本来就是跨批交错的。**现在没有「唯一进行中」槽位**，状态由内容算：

- `not_started`（未开始）—— 未关闭 + 批里还没有需求；
- `in_progress`（进行中）—— 未关闭 + 还有需求是 `open`（**多条批可同时进行中**）；
- `awaiting_accept`（待验收）—— 未关闭 + 批内需求全 `done`；
- `closed`（已收）—— `closed_at` 非空（验收结束，或取消；取消的批可以 `restore` 恢复）。

落库只有 `closed` / `open`（`closed_at` 决定）；没有 `start` 动作、没有 `status` 写字段。未关闭的批按 `updatedAt`（写批 / 批内需求变更都会触碰）倒序排 —— 卡片上直接写「最后更新」相对时间（1m / 1d 那种，与任务列表同一个格式器）；2026-12-21 去掉了「最近在做」焦点标签。

## 工具面（`requirement_*`，多值）

- `batch({ action: "create", title })`：**显式建批**（新建的批是 `not_started`）。
- `requirement_upsert({ batch, items })`：新建 / 修改，一次多条；**新建必须给 `batch`**（不给就报错，指路 `batch create`）；改已有需求（给了 `id`）可省 `batch`；做完一条**立刻**把它的 `status` 标 `"done"`（可一次多条）。
- `requirement_get({ ids? | batch? })` / `requirement_list({ batch?, status? })`：查询也能一次多条 / 按批取。
- `requirement_drop({ ids, reason })`：一次删多条（从所在批移走 + journal 记原因）。
- `batch({ action })`：`create` / `update` / `reply`（给人提的修改要求盖章）/ `close`（取消）/ `restore`（恢复取消的批）。
- **没有 `accept`**：验收是人点的（RPC `batches.accept` / `requirements.acceptBatch`）。
- **没有 `start`**：状态是派生的，不用手工开始。

## 勾选与验收（2026-12-17 用户：全 AI 负责）

- **需求勾选只有 bot / AI 能做**：人界面**没有打勾 / 勾选按钮**；人只写修改要求（`notes`）和点「验收」。
- 人写错的修改要求 / 作废的可以**删掉**（修改要求行上的删除按钮 / RPC `batches.removeNote`）：删掉后不再挡验收（2026-12-20）。
- bot 没标 `done` = 人无法验收 = 活没交付；不要没标 `done` 就说「等你验收」。
- 任何未关闭的批都能直接验收：需求全 done + 修改要求全收掉即可。

1. 批里**需求全部标成 `done`**（bot 标注的完成）；
2. 人的修改要求全部收掉（`notes` 里还有 `todo` / `check` 会被拒）；
3. 人点验收 → `requirements` 里还 open 的 `done` 一次全关成 `closed`、这批 `closed`。

`todos` 不挡验收（它只是 bot 的内部记录）；`plan` / `todos` 不是给验收看的。要记的决策 / 踩坑 / 里程碑 / 进度写 `journal`（`memo` 字段 2026-12-22 已删，与 journal 重复）。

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
- 恢复 `batch_id` / 批次标签 / 待选池 / 单条焦点 / owner / `prep` / `active` / `start` —— 已退役，想回来先问人。
