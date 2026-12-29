# @diy-agent/context

## [0.2.0-dev.1](https://github.com/diy-agent/diy/compare/context-v0.2.0-dev...context-v0.2.0-dev.1) (2026-12-29)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))

## [0.2.0-dev](https://github.com/diy-agent/diy/compare/context-v0.1.3...context-v0.2.0-dev) (2026-12-28)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))

## 0.1.3

### Patch Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

## 0.1.2

### Patch Changes

- 4afc227: 输出约定补 3 条回复结构规则（结论先行 / 列表编号表格 / ASCII 图），conventions 说明同步「回复结构」与冲突优先级
