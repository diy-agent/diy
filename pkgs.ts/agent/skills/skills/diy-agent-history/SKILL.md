---
name: diy-agent-history
description: 历史检索指南（overview → search → get → related 的 10 条固定指令；无结果看 coverage、截断续读）—— 要翻旧聊天/历史记录时读。
---

# diy-agent-history —— 历史检索指南（RFC v2 §11）

找历史先 `overview` → `search` → `get` → `related`；无结果看 `coverage`。

1. 当前 WorkItem / 已确认决策 / 账本 / 产物索引优先于翻旧聊天；
2. 先判问题类型选数据域，不机械走层级；
3. 不要一次性拉全部历史；
4. 找回老历史先 `api.history.timeline({ id: '<房间 id>' })`（tier1 主时间线 + tier2 更早的 user 发言，带预算；
   工具/思考折成 steps-index）；要发给模型的原文用 `api.history.messages({ id, turns })`；
   更早的：`overview` 看目录 → `search` 定位（拿 ref）→ `get` 原文 → `related` 追关联；
   跨全库 `search` 必须显式 scope（能限定房间就给 `filters.chatId`）；
5. snippet 只是定位，不是证据；
6. 无结果先看 `coverage` / `hasMore`，不要认定不存在；
7. 截断用 `nextOffset` 续读，不重搜；
8. 摘要 / memory 不能冒充原始记录；
9. 决策原因 / 用户原话 / 执行结果尽量读原始证据（`get`）；
10. 别为查历史先做全量 SQL 或完整 Timeline（`db.query` 只是 P4 兜底）。
