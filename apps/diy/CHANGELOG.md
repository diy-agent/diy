# @diy-agent/app-diy

## 0.3.0

### Minor Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

- cc6799b: **worker 租约（批 11 / u42 · PR-A）**：新表 `work_worker_leases`（迁移 148）+ `work_items` 三列（`assignee_bot_id` / `deliverable` / `receipt`）；worker bot（`origin=worker` · `parent_bot_id`）+ Session 1:1 WorkItem + fencing token 写校验（acquire / heartbeat / release / revoke / list / reclaimExpired / write）；RPC `workerLeases.*` + agent 工具 `worker_lease_*`。

### Patch Changes

- Updated dependencies [3898a9b]
- Updated dependencies [cc6799b]
    - @diy-agent/agent@0.0.4
    - @diy-agent/agent-client@0.0.3
    - @diy-agent/agent-protocol@0.0.3
    - @diy-agent/agent-runtime@0.0.3
    - @diy-agent/agent-tools-contracts@0.1.3
    - @diy-agent/attachment@0.0.3
    - @diy-agent/chat-tools@0.1.3
    - @diy-agent/code-runtime@0.1.3
    - @diy-agent/compaction@0.1.3
    - @diy-agent/context@0.1.3
    - @diy-agent/entity-runtime@0.1.0
    - @diy-agent/protocol@0.1.0
    - @diy-agent/work-tools@0.2.0
    - @diy-agent/log@0.1.3
    - @diy-agent/migration@0.2.0
    - @diy-agent/rpc@0.2.3
    - @diy-agent/sqlite@0.1.3
    - @diy-agent/llm-provider@0.1.3
    - @diy-agent/model-runtime@0.1.3
    - @diy-agent/test-llm@0.1.2
    - @diy-agent/a2ui@0.0.4
    - @diy-agent/agent-ui@0.0.4
    - @diy-agent/agent-ui-shadcn@0.0.4
    - @diy-agent/chat-core@0.0.4
    - @diy-agent/chat-transport-rpc@0.0.4
    - @diy-agent/entity-chat@0.0.4
    - @diy-agent/ui-shadcn@0.1.2
    - @diy-agent/workbench-shell@0.1.3
    - @diy-agent/work@0.2.0

## 0.0.5

### Patch Changes

- a0ce5b5: GitHub Releases 分发 + electron-updater 自动更新：electron-builder 三平台配置（win nsis / mac zip / publish github / 图标 res）、主进程 updater（检查→下载→等轮末空闲→安装重启）、preload 暴露 window.diyUpdater、server 新增 GET /api/idle、.github/workflows/release.yml 三平台发版、docs/toolchain.md 发版节
- Updated dependencies
- Updated dependencies [fb7923f]
- Updated dependencies [4afc227]
    - @diy-agent/agent-tools-contracts@0.1.2
    - @diy-agent/code-runtime@0.1.2
    - @diy-agent/compaction@0.1.2
    - @diy-agent/log@0.1.2
    - @diy-agent/migration@0.1.2
    - @diy-agent/protocol@0.0.3
    - @diy-agent/rpc@0.2.2
    - @diy-agent/model-runtime@0.1.2
    - @diy-agent/a2ui@0.0.3
    - @diy-agent/agent-ui@0.0.3
    - @diy-agent/agent-ui-shadcn@0.0.3
    - @diy-agent/chat-core@0.0.3
    - @diy-agent/chat-transport-rpc@0.0.3
    - @diy-agent/entity-chat@0.0.3
    - @diy-agent/work@0.1.2
    - @diy-agent/work-tools@0.1.2
    - @diy-agent/jobs@0.1.2
    - @diy-agent/chat-tools@0.1.2
    - @diy-agent/entity-runtime@0.0.3
    - @diy-agent/sqlite@0.1.2
    - @diy-agent/workbench-shell@0.1.2
    - @diy-agent/agent@0.0.3
    - @diy-agent/context@0.1.2
