# @diy-agent/chat-tools

## [0.2.0-dev.2](https://github.com/diy-agent/diy/compare/chat-tools-v0.2.0-dev.1...chat-tools-v0.2.0-dev.2) (2026-12-29)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from 0.1.0-dev.1 to 0.1.0-dev.2
    * @diy-agent/agent-tools-contracts bumped from 0.1.4-dev.1 to 0.1.4-dev.2
    * @diy-agent/jobs bumped from 0.1.3-dev to 0.1.3-dev.1
    * @diy-agent/model-runtime bumped from 0.1.4-dev.1 to 0.1.4-dev.2
    * @diy-agent/os bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/tools bumped from 0.1.5-dev to 0.1.5-dev.1

## [0.2.0-dev.1](https://github.com/diy-agent/diy/compare/chat-tools-v0.2.0-dev...chat-tools-v0.2.0-dev.1) (2026-12-28)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/agent-tools-contracts bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/model-runtime bumped from 0.1.4-dev to 0.1.4-dev.1

## [0.2.0-dev](https://github.com/diy-agent/diy/compare/chat-tools-v0.1.3...chat-tools-v0.2.0-dev) (2026-12-28)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from * to 0.1.0-dev
    * @diy-agent/agent-tools-contracts bumped from * to 0.1.4-dev
    * @diy-agent/jobs bumped from * to 0.1.3-dev
    * @diy-agent/model-runtime bumped from * to 0.1.4-dev
    * @diy-agent/os bumped from * to 0.2.0-dev
    * @diy-agent/tools bumped from * to 0.1.5-dev

## 0.1.3

### Patch Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

- Updated dependencies [3898a9b]
    - @diy-agent/agent@0.0.4
    - @diy-agent/agent-tools-contracts@0.1.3
    - @diy-agent/attachment@0.0.3
    - @diy-agent/code-runtime@0.1.3
    - @diy-agent/tools@0.1.3
    - @diy-agent/os@0.1.2
    - @diy-agent/llm-provider@0.1.3
    - @diy-agent/model-runtime@0.1.3

## 0.1.2

### Patch Changes

- fb7923f: 平台调用收口到 `@diy-agent/os` + OS 边界护栏（批 7 u24 / u25）：

    - 新增 `scripts/check-os-boundary.mjs`（接 `./sha.sh check all`，规范 `docs/standards/runtime-boundaries.md#os-boundary`）：`pkgs.ts` / `apps` 源码里出现 `process.platform` / `process.arch` / `process.versions.electron` / `node:os` 的 `platform()`/`arch()`/`type()` 即红（`pkgs.ts/core/os/` 与测试豁免，逃生口 `// os-boundary-ok: <理由>`）
    - `@diy-agent/os`：新增能力位 `sips` / `launchd`、策略方法 `openUrlCommand` / `openDirCommand` 与 `nodeChildEnv(env)`（Electron 里 fork Node 子进程要带 `ELECTRON_RUN_AS_NODE=1`）；shell 探测（`detectShells` / `discoverShellSpecs` 等）与 `noShellHint`、`ShellSpec`/`Invocation` 类型从 `@diy-agent/tools` 上移进 os（tools 重导出，出口不变）；os 不再依赖 tools（依赖方向改为 tools → os）
    - `@diy-agent/tools`：`defaultShellRuntime` 改取 `os.caps.processGroups` + `os.killOwned`（不读平台）
    - `@diy-agent/jobs`：`defaultJobCaps` 改取 `os.caps.*` + `os.killOwned` / `os.jobAlive`
    - `@diy-agent/chat-tools`：`read_image` 的 sips 判定走 `os.caps.sips`
    - `@diy-agent/app-shell`：`stayAliveOnClose` 的 macOS 语义判定走 `os.caps.keepRunningOnWindowClose`
    - `@diy-agent/entity-runtime` / `@diy-agent/sqlite`：fork 子进程的 env 走 `nodeChildEnv(env)`（不再各自读 `process.versions.electron`）
    - `@diy-agent/workbench-shell`：swipe 的手势结束判定改为「观察到的浏览器行为」（是否真的补零 delta wheel 结束事件），不再读 `navigator.platform`

- Updated dependencies
- Updated dependencies [fb7923f]
- Updated dependencies [4afc227]
- Updated dependencies [bda951b]
    - @diy-agent/agent-tools-contracts@0.1.2
    - @diy-agent/code-runtime@0.1.2
    - @diy-agent/model-runtime@0.1.2
    - @diy-agent/os@0.1.1
    - @diy-agent/tools@0.1.2
    - @diy-agent/jobs@0.1.2
    - @diy-agent/agent@0.0.3
