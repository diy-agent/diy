---
'@diy-agent/migration': minor
'@diy-agent/work': minor
'@diy-agent/protocol': minor
'@diy-agent/entity-runtime': minor
'@diy-agent/app-diy': minor
'@diy-agent/diy': minor
---

**task bot 收敛（批 11 / u43 · PR-A：数据 + 服务）**：迁移 150 —— `work_tasks.owner_bot_id` → 所属项目的 dir bot；加 Work 级覆盖三列（`model_key` / `reasoning_effort` 从原 task bot 粘性回填、`instructions` 不回填）；task bots 软删（保留历史只读）；新表 `chat_focus_work`（dir bot 房的当前聚焦 Work）。`listChats` 不再派生 task 房；`tasks.create` 只写 Work 行（不建 bot / 房）；`tasks.list` / `tasks.focus` / `tasks.update` 支持 Work 覆盖列；旧 task 房 `chat.history` 只读；dir bot 房聚焦 Work 时上下文（`vars.work` + 账本节 + instructions 覆盖提示）与域工具绑定到聚焦 Work（无聚焦给可读错误）；委派 `spawnDelegatedChild` 改查 `work_tasks` 并用 `owner_bot_id`（dir bot）派 worker。
