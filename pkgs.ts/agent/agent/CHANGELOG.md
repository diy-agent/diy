# @diy-agent/agent

## [0.1.0-dev.2](https://github.com/diy-agent/diy/compare/agent-v0.1.0-dev.1...agent-v0.1.0-dev.2) (2026-12-29)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))


### Bug Fixes

* **work:** u74 跟进 —— 上下文只留 vars.works + 自动归档 journal/公告 + UI 消费点收口 ([#1348](https://github.com/diy-agent/diy/issues/1348)) ([2891afa](https://github.com/diy-agent/diy/commit/2891afa4e3214be41b65244f50e0c30f49664e71))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/sqlite bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/compaction bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/context bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/migration bumped from 0.4.0-dev.1 to 0.4.0-dev.2
    * @diy-agent/model-runtime bumped from 0.1.4-dev.1 to 0.1.4-dev.2
    * @diy-agent/protocol bumped from 0.3.0-dev.1 to 0.3.0-dev.2

## [0.1.0-dev.1](https://github.com/diy-agent/diy/compare/agent-v0.1.0-dev...agent-v0.1.0-dev.1) (2026-12-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/migration bumped from 0.4.0-dev to 0.4.0-dev.1
    * @diy-agent/model-runtime bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/protocol bumped from 0.3.0-dev to 0.3.0-dev.1

## [0.1.0-dev](https://github.com/diy-agent/diy/compare/agent-v0.0.5...agent-v0.1.0-dev) (2026-12-28)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))


### Bug Fixes

* **work:** u74 跟进 —— 上下文只留 vars.works + 自动归档 journal/公告 + UI 消费点收口 ([#1348](https://github.com/diy-agent/diy/issues/1348)) ([2891afa](https://github.com/diy-agent/diy/commit/2891afa4e3214be41b65244f50e0c30f49664e71))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/sqlite bumped from * to 0.1.4-dev
    * @diy-agent/compaction bumped from * to 0.1.4-dev
    * @diy-agent/context bumped from * to 0.2.0-dev
    * @diy-agent/migration bumped from * to 0.4.0-dev
    * @diy-agent/model-runtime bumped from * to 0.1.4-dev
    * @diy-agent/protocol bumped from * to 0.3.0-dev

## 0.0.5

### Patch Changes

- 80c435a: **公开仓私有信息清理（批 13 / u47）**：发版工作流与文档去掉私有域名 / 对象存储账户端点 / 桶名，改为 secret 注入与泛称；`DIR_SUGGESTIONS` 不再内置具体本机仓库路径（改为空数组，由用户自行填写）；文档、测试夹具与注释中的私有仓库名、本机用户名路径改占位或通用名称。
- Updated dependencies [80c435a]
- Updated dependencies [f942db5]
- Updated dependencies [b3e6fcb]
    - @diy-agent/llm-provider@0.1.4
    - @diy-agent/migration@0.3.0
    - @diy-agent/protocol@0.2.0

## 0.0.4

### Patch Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

- Updated dependencies [3898a9b]
- Updated dependencies [cc6799b]
    - @diy-agent/attachment@0.0.3
    - @diy-agent/compaction@0.1.3
    - @diy-agent/context@0.1.3
    - @diy-agent/protocol@0.1.0
    - @diy-agent/migration@0.2.0
    - @diy-agent/sqlite@0.1.3
    - @diy-agent/llm-provider@0.1.3
    - @diy-agent/model-runtime@0.1.3

## 0.0.3

### Patch Changes

- 4afc227: 输出约定补 3 条回复结构规则（结论先行 / 列表编号表格 / ASCII 图），conventions 说明同步「回复结构」与冲突优先级
- Updated dependencies
- Updated dependencies [fb7923f]
- Updated dependencies [4afc227]
    - @diy-agent/compaction@0.1.2
    - @diy-agent/migration@0.1.2
    - @diy-agent/protocol@0.0.3
    - @diy-agent/model-runtime@0.1.2
    - @diy-agent/sqlite@0.1.2
    - @diy-agent/context@0.1.2
