---
'@diy-agent/entity-chat': minor
'@diy-agent/agent-ui-shadcn': minor
'@diy-agent/chat-transport-rpc': minor
'@diy-agent/app-diy': minor
'@diy-agent/diy-runtime': patch
---

**新 Work 模型 UI 重设计（批 15 / lab 实验）**：侧栏只列 bot（Work 不再挂在 bot 下）；bot 行加 6 格蜂窝表示内部工作状态（active worker 租约 → 绿闪可点、open → 琥珀、closed → 空心；单行 / 两行两档密度，标题栏按钮切换）；bot 页右栏 Work 面板（聚焦 Work 的 WorkItem 列表 + worker 芯片 + Works 选择）；对话流内注入「工作事件卡」（聚焦 Work 最近 journal，可折叠）；worker 会话抽屉（`workerLeases.list` + `chat.history(sessionId)` 只读 + 追加指令占位）；顺手修 `seed-diy-sample` 的样例数据 import 路径与 CSP 的 `ws://[::1]:*` 无效源。
