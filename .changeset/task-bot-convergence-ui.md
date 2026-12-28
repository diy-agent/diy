---
'@diy-agent/entity-chat': minor
'@diy-agent/chat-transport-rpc': minor
'@diy-agent/app-diy': minor
'@diy-agent/diy': minor
---

**task bot 收敛（批 11 / u43 · PR-B：UI）**：Work 页（`/work/<taskId>`：顶栏 #号/标题/状态/owner/项目 · 左目标账本 · 中概览 +「在对话里打开」+ Work 级覆盖编辑 + 历史对话只读分页 · 下诊断 journal/产物）；侧栏项目树下的未关闭行改为 Work 行（来自 `tasks.list`）、历史区列已关闭 Work、置顶只对房生效；dir bot 房（项目页）加「当前聚焦 Work」条（点开 Work 页 / 清除）；旧 `/chat/<taskId>`、`/task/<taskId>` 重定向到 `/work/<taskId>`；`ref:task` / `@n` 引用点击打开 Work 页。
