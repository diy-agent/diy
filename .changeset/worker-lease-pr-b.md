---
'@diy-agent/delegation': minor
'@diy-agent/work': minor
'@diy-agent/entity-runtime': minor
'@diy-agent/protocol': minor
'@diy-agent/migration': minor
'@diy-agent/app-diy': minor
'@diy-agent/diy': minor
---

**worker 租约（批 11 / u42 · PR-B）**：委派切流 —— 新委派（`delegation.delegate` / `tasks.spawn`）走 acquire worker 租约（worker bot + Session，不建子 task 账本 / 不建子批 / 不建 delegates 边）；`parentWorkItemId` 必填；迁移 149 给 `work_delegations` 加 `lease_id`（历史行 NULL 只读保留）；收口 / 停止映射到 release / revoke 租约；worker Session 可运行（`chatOf` 解析 `type='worker'`，不进侧栏）。
