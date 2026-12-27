---
'@diy-agent/app-diy': minor
'@diy-agent/diy': minor
'@diy-agent/agent': patch
'@diy-agent/agent-client': patch
'@diy-agent/agent-protocol': patch
'@diy-agent/agent-runtime': patch
'@diy-agent/agent-tools-contracts': patch
'@diy-agent/attachment': patch
'@diy-agent/chat-tools': patch
'@diy-agent/code-runtime': patch
'@diy-agent/compaction': patch
'@diy-agent/context': patch
'@diy-agent/entity-runtime': patch
'@diy-agent/protocol': patch
'@diy-agent/tools': patch
'@diy-agent/work-tools': patch
'@diy-agent/log': patch
'@diy-agent/migration': patch
'@diy-agent/os': patch
'@diy-agent/rpc': patch
'@diy-agent/sqlite': patch
'@diy-agent/llm-provider': patch
'@diy-agent/model-runtime': patch
'@diy-agent/test-llm': patch
'@diy-agent/a2ui': patch
'@diy-agent/agent-ui': patch
'@diy-agent/agent-ui-shadcn': patch
'@diy-agent/chat-core': patch
'@diy-agent/chat-transport-rpc': patch
'@diy-agent/cost-monitor': patch
'@diy-agent/entity-chat': patch
'@diy-agent/ui-shadcn': patch
'@diy-agent/workbench-shell': patch
---

**diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

**壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。
