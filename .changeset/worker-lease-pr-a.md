---
'@diy-agent/work': minor
'@diy-agent/work-tools': minor
'@diy-agent/entity-runtime': minor
'@diy-agent/protocol': minor
'@diy-agent/migration': minor
'@diy-agent/app-diy': minor
'@diy-agent/diy': minor
---

**worker 租约（批 11 / u42 · PR-A）**：新表 `work_worker_leases`（迁移 148）+ `work_items` 三列（`assignee_bot_id` / `deliverable` / `receipt`）；worker bot（`origin=worker` · `parent_bot_id`）+ Session 1:1 WorkItem + fencing token 写校验（acquire / heartbeat / release / revoke / list / reclaimExpired / write）；RPC `workerLeases.*` + agent 工具 `worker_lease_*`。
