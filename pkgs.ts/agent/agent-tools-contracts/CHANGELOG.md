# @diy-agent/agent-tools-contracts

## [0.1.4-dev.2](https://github.com/diy-agent/diy/compare/agent-tools-contracts-v0.1.4-dev.1...agent-tools-contracts-v0.1.4-dev.2) (2026-12-29)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from 0.1.0-dev.1 to 0.1.0-dev.2
    * @diy-agent/jobs bumped from 0.1.3-dev to 0.1.3-dev.1
    * @diy-agent/model-runtime bumped from 0.1.4-dev.1 to 0.1.4-dev.2

## [0.1.4-dev.1](https://github.com/diy-agent/diy/compare/agent-tools-contracts-v0.1.4-dev...agent-tools-contracts-v0.1.4-dev.1) (2026-12-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/model-runtime bumped from 0.1.4-dev to 0.1.4-dev.1

## [0.1.4-dev](https://github.com/diy-agent/diy/compare/agent-tools-contracts-v0.1.3...agent-tools-contracts-v0.1.4-dev) (2026-12-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from * to 0.1.0-dev
    * @diy-agent/jobs bumped from * to 0.1.3-dev
    * @diy-agent/model-runtime bumped from * to 0.1.4-dev

## 0.1.3

### Patch Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

- Updated dependencies [3898a9b]
    - @diy-agent/agent@0.0.4
    - @diy-agent/attachment@0.0.3
    - @diy-agent/code-runtime@0.1.3
    - @diy-agent/llm-provider@0.1.3
    - @diy-agent/model-runtime@0.1.3

## 0.1.2

### Patch Changes

- 补齐 2026-12-22 全量发 npm 之后累积的未发改动（期间合入的 PR 没带 changeset）：#1310 context 重构（provider 化 / deep diff / signal-causes）、#1314 opencode-go 限额 meter + 缓存提示、#1317 Bot 第一模型数据层（migration 146）、#1318 requirement → WorkItem 全量改名（migration 147）、#1299 / #1301–#1305 / #1308 / #1309 等。
- Updated dependencies
- Updated dependencies [fb7923f]
- Updated dependencies [4afc227]
    - @diy-agent/code-runtime@0.1.2
    - @diy-agent/model-runtime@0.1.2
    - @diy-agent/jobs@0.1.2
    - @diy-agent/agent@0.0.3
