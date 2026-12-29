# @diy-agent/agent-runtime

## [0.0.5-dev.2](https://github.com/diy-agent/diy/compare/agent-runtime-v0.0.5-dev.1...agent-runtime-v0.0.5-dev.2) (2026-12-29)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from 0.1.0-dev.1 to 0.1.0-dev.2
    * @diy-agent/context bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/model-runtime bumped from 0.1.4-dev.1 to 0.1.4-dev.2
    * @diy-agent/protocol bumped from 0.3.0-dev.1 to 0.3.0-dev.2

## [0.0.5-dev.1](https://github.com/diy-agent/diy/compare/agent-runtime-v0.0.5-dev...agent-runtime-v0.0.5-dev.1) (2026-12-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/model-runtime bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/protocol bumped from 0.3.0-dev to 0.3.0-dev.1

## [0.0.5-dev](https://github.com/diy-agent/diy/compare/agent-runtime-v0.0.4...agent-runtime-v0.0.5-dev) (2026-12-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from * to 0.1.0-dev
    * @diy-agent/context bumped from * to 0.2.0-dev
    * @diy-agent/model-runtime bumped from * to 0.1.4-dev
    * @diy-agent/protocol bumped from * to 0.3.0-dev

## 0.0.4

### Patch Changes

- 80c435a: **公开仓私有信息清理（批 13 / u47）**：发版工作流与文档去掉私有域名 / 对象存储账户端点 / 桶名，改为 secret 注入与泛称；`DIR_SUGGESTIONS` 不再内置具体本机仓库路径（改为空数组，由用户自行填写）；文档、测试夹具与注释中的私有仓库名、本机用户名路径改占位或通用名称。
- Updated dependencies [80c435a]
- Updated dependencies [f942db5]
- Updated dependencies [b3e6fcb]
    - @diy-agent/agent@0.0.5
    - @diy-agent/llm-provider@0.1.4
    - @diy-agent/protocol@0.2.0

## 0.0.3

### Patch Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

- Updated dependencies [3898a9b]
- Updated dependencies [cc6799b]
    - @diy-agent/agent@0.0.4
    - @diy-agent/agent-protocol@0.0.3
    - @diy-agent/context@0.1.3
    - @diy-agent/protocol@0.1.0
    - @diy-agent/llm-provider@0.1.3
    - @diy-agent/model-runtime@0.1.3
