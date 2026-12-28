---
'@diy-agent/protocol': minor
'@diy-agent/flow-loop': minor
'@diy-agent/work': minor
'@diy-agent/work-tools': patch
'@diy-agent/entity-runtime': minor
'@diy-agent/chat-transport-rpc': minor
'@diy-agent/entity-chat': minor
'@diy-agent/app-diy': minor
---

**Work 级验收 + 进行中 Work 自动挂上下文（u74）**：flow-loop 自动挡在收完 done WorkItem 后，遇到「WorkItem 全 closed + flow 走完 / 无 flow + 无在办委派」的完成 Work 自动 close 归档（CAS + 授权内，落 journal + 房间公告）；人参与挡保留人对 Work 级的验收/打回（新增 `tasks.accept` / `tasks.reject`，判据与自动挡同一套；删 WorkItem 级 `workItems.accept/reject`）；上下文改用 **唯一** `vars.works` map（key = Work 号，只含进行中 open Work，聚焦 Work 是 focused:true 的条目；归档即整项消失；按 work key 走增量；删旧 `vars.workItems` / `vars.work` 单元）；UI 待我处理 + Works 卡片改为 Work 级验收/打回，WorkItemBoardView 去掉条目级验收按钮。
