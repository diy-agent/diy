---
desc: 需求与批次用法：需求必属某批（prep → active → closed）；bot 标 done、人点验收；plan / todos / memo 是 bot 内部记录
updated: 2026-12-16
---

## 两层，一句话各自管什么

- **需求（requirement）= 一句能被验收的需求**：`requirement`（全文，唯一的名字）+ `status`：`open`（没做完）/ `done`（**bot 标注完成**）/ `closed`（**人验收后**）+ 来源。步骤 / 做法 / 验收口径**不写在需求上**。
- **批次（batch）= 这批是怎么回事**：`title` / `status` / `requirements`（有序 = 做的顺序）/ `plan` / `todos` / `memo`（bot 记事本）/ `accept` / `invariant` / `git{worktree,branch,pr}` / `notes`。
- **需求必属某一批**：没有「待选池」。同任务**同时最多一条 active**，准备批（prep）可多条。

## 批次三态

- `prep` —— 准备（未开始）：可多条；bot 可以先在上面写 `plan` / `todos` / `memo`。
- `active` —— 进行中：同一任务最多一条（部分唯一索引兜底）。
- `closed` —— 已收（验收结束，或取消；取消的批可以 `restore` 恢复）。

## 工具面（`requirement_*`，多值）

- `requirement_upsert({ items, batch? })`：新建 / 修改，一次多条；**没给 `batch` 就自动开一批准备批**；做完一条**立刻**把它的 `status` 标 `"done"`（可一次多条）。
- `requirement_get({ ids? | batch? })` / `requirement_list({ batch?, status? })`：查询也能一次多条 / 按批取。
- `requirement_drop({ ids, reason })`：一次删多条（从所在批移走 + journal 记原因）。
- `batch({ action })`：`create` / `update` / `start`（prep → active）/ `reply`（给人批注盖章）/ `close`（取消）/ `restore`（恢复取消的批）。
- **没有 `accept`**：验收是人点的（RPC `batches.accept` / `requirements.acceptBatch`）。

## 勾选与验收（2026-12-17 用户：全 AI 负责）

- **需求勾选只有 bot / AI 能做**：人界面**没有打勾 / 勾选按钮**；人只写意见（`notes`）和点「验收」。
- bot 没标 `done` = 人无法验收 = 活没交付；不要没标 `done` 就说「等你验收」。

- 准备批（prep）**不必先 `start` 也能验收**：需求全 done + 批注全收掉即可（2026-12-17 用户：未激活的批次无法审批导致卡壳）。

1. 批里**需求全部标成 `done`**（bot 标注的完成）；
2. 人的批注全部收掉（`notes` 里还有 `todo` / `check` 会被拒）；
3. 人点验收 → `requirements` 里还 open 的 `done` 一次全关成 `closed`、这批 `closed`。

`todos` 不挡验收（它只是 bot 的内部记录）；`plan` / `todos` / `memo` 不是给验收看的。

## 取消（close）与恢复（restore）

- `close` = 取消这批：**prep / active 都能取消**；只打 `closed` 标记，**成员留在批上不动**（不挪去别的批、不删、不关需求）。
- `restore`（RPC `batches.restore`）= 恢复取消的批：`closed → prep`，成员原样还在；恢复后可再 `start` / 验收。
- `requirement_drop` 才是真删（并落 journal 说明原因）。

## vars（上下文）

- `vars.batches`：**未完成批次**（prep / active）的 **map**（key = 批号）—— 每个批是一个动态单元（`batches['1']`），改哪批发哪一条增量。
- `vars.requirements`：只剩 `counts`（open / done / closed）+ `hint`；全量需求在 `batches` 里。

## 反例（写错格子）

- 把步骤拆成多条 requirement —— 步骤进批次的 `plan`，需求只放「做完能被验收的产出」。
- 在需求上写 plan / todos / memo —— 这些只属于批次。
- bot 把需求标 `closed`（关闭权在人）、或调 `accept` —— 验收只能人点。
- 恢复 `batch_id` / 批次标签 / 待选池 / 单条焦点 / owner —— 已退役，想回来先问人。
