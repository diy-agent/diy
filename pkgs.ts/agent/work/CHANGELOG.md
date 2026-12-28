# @diy-agent/work

## 0.3.0

### Minor Changes

- f942db5: **task bot 收敛（批 11 / u43 · PR-A：数据 + 服务）**：迁移 150 —— `work_tasks.owner_bot_id` → 所属项目的 dir bot；加 Work 级覆盖三列（`model_key` / `reasoning_effort` 从原 task bot 粘性回填、`instructions` 不回填）；task bots 软删（保留历史只读）；新表 `chat_focus_work`（dir bot 房的当前聚焦 Work）。`listChats` 不再派生 task 房；`tasks.create` 只写 Work 行（不建 bot / 房）；`tasks.list` / `tasks.focus` / `tasks.update` 支持 Work 覆盖列；旧 task 房 `chat.history` 只读；dir bot 房聚焦 Work 时上下文（`vars.work` + 账本节 + instructions 覆盖提示）与域工具绑定到聚焦 Work（无聚焦给可读错误）；委派 `spawnDelegatedChild` 改查 `work_tasks` 并用 `owner_bot_id`（dir bot）派 worker。
- b3e6fcb: **worker 租约（批 11 / u42 · PR-B）**：委派切流 —— 新委派（`delegation.delegate` / `tasks.spawn`）走 acquire worker 租约（worker bot + Session，不建子 task 账本 / 不建子批 / 不建 delegates 边）；`parentWorkItemId` 必填；迁移 149 给 `work_delegations` 加 `lease_id`（历史行 NULL 只读保留）；收口 / 停止映射到 release / revoke 租约；worker Session 可运行（`chatOf` 解析 `type='worker'`，不进侧栏）。

### Patch Changes

- Updated dependencies [f942db5]
- Updated dependencies [b3e6fcb]
    - @diy-agent/protocol@0.2.0

## 0.2.0

### Minor Changes

- cc6799b: **worker 租约（批 11 / u42 · PR-A）**：新表 `work_worker_leases`（迁移 148）+ `work_items` 三列（`assignee_bot_id` / `deliverable` / `receipt`）；worker bot（`origin=worker` · `parent_bot_id`）+ Session 1:1 WorkItem + fencing token 写校验（acquire / heartbeat / release / revoke / list / reclaimExpired / write）；RPC `workerLeases.*` + agent 工具 `worker_lease_*`。

### Patch Changes

- Updated dependencies [3898a9b]
- Updated dependencies [cc6799b]
    - @diy-agent/context@0.1.3
    - @diy-agent/protocol@0.1.0
    - @diy-agent/sqlite@0.1.3

## 0.1.2

### Patch Changes

- 补齐 2026-12-22 全量发 npm 之后累积的未发改动（期间合入的 PR 没带 changeset）：#1310 context 重构（provider 化 / deep diff / signal-causes）、#1314 opencode-go 限额 meter + 缓存提示、#1317 Bot 第一模型数据层（migration 146）、#1318 requirement → WorkItem 全量改名（migration 147）、#1299 / #1301–#1305 / #1308 / #1309 等。
- Updated dependencies
- Updated dependencies [fb7923f]
- Updated dependencies [4afc227]
    - @diy-agent/protocol@0.0.3
    - @diy-agent/sqlite@0.1.2
    - @diy-agent/context@0.1.2
