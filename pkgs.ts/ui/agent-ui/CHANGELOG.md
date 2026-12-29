# @diy-agent/agent-ui

## [0.1.0-dev.1](https://github.com/diy-agent/diy/compare/agent-ui-v0.1.0-dev...agent-ui-v0.1.0-dev.1) (2026-12-29)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))

## [0.1.0-dev](https://github.com/diy-agent/diy/compare/agent-ui-v0.0.5...agent-ui-v0.1.0-dev) (2026-12-28)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))

## 0.0.5

### Patch Changes

- 80c435a: **公开仓私有信息清理（批 13 / u47）**：发版工作流与文档去掉私有域名 / 对象存储账户端点 / 桶名，改为 secret 注入与泛称；`DIR_SUGGESTIONS` 不再内置具体本机仓库路径（改为空数组，由用户自行填写）；文档、测试夹具与注释中的私有仓库名、本机用户名路径改占位或通用名称。

## 0.0.4

### Patch Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

- Updated dependencies [3898a9b]
    - @diy-agent/agent-client@0.0.3
    - @diy-agent/agent-protocol@0.0.3

## 0.0.3

### Patch Changes

- 补齐 2026-12-22 全量发 npm 之后累积的未发改动（期间合入的 PR 没带 changeset）：#1310 context 重构（provider 化 / deep diff / signal-causes）、#1314 opencode-go 限额 meter + 缓存提示、#1317 Bot 第一模型数据层（migration 146）、#1318 requirement → WorkItem 全量改名（migration 147）、#1299 / #1301–#1305 / #1308 / #1309 等。
