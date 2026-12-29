# @diy-agent/entity-runtime

## [0.3.0-dev.2](https://github.com/diy-agent/diy/compare/entity-runtime-v0.3.0-dev.1...entity-runtime-v0.3.0-dev.2) (2026-12-29)


### Features

* **migration:** 遗留数据重构（u52，迁移 153）—— 旧子 Work / task bot / legacy delegation 迁移 + 字段补值 ([#1359](https://github.com/diy-agent/diy/issues/1359)) ([731d140](https://github.com/diy-agent/diy/commit/731d1405bf9086a6219efc0a7e328595ea90f24d))
* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))
* **work:** Work 级验收 + 进行中 Work 自动挂上下文（u74） ([#1346](https://github.com/diy-agent/diy/issues/1346)) ([13aa63d](https://github.com/diy-agent/diy/commit/13aa63d94511cadc9b181255af3f52f354f76e16))
* **work:** 取消聚焦 Work + Work 活动时间 + Work 级工具显式传 workId（u80/u81/u82） ([#1360](https://github.com/diy-agent/diy/issues/1360)) ([476089e](https://github.com/diy-agent/diy/commit/476089ee498ab7bd27f01f2194912cdebe0961ba))
* **work:** 批次 15 UI 修复 + worker 租约改 Work 级（u78）+ 蜂窝一格=一个 Work ([#1355](https://github.com/diy-agent/diy/issues/1355)) ([f259d25](https://github.com/diy-agent/diy/commit/f259d25ad397f6f8dd2cbfb625915f989eb62343))


### Bug Fixes

* **recovery:** 已软删 bot 的房间不进恢复清单（interruptedByChat 排除 deleted_at） ([#1357](https://github.com/diy-agent/diy/issues/1357)) ([ab819cb](https://github.com/diy-agent/diy/commit/ab819cbf61071a2f90c801f704d9ef183990f276))
* **work:** u74 跟进 —— 上下文只留 vars.works + 自动归档 journal/公告 + UI 消费点收口 ([#1348](https://github.com/diy-agent/diy/issues/1348)) ([2891afa](https://github.com/diy-agent/diy/commit/2891afa4e3214be41b65244f50e0c30f49664e71))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from 0.1.0-dev.1 to 0.1.0-dev.2
    * @diy-agent/agent-runtime bumped from 0.0.5-dev.1 to 0.0.5-dev.2
    * @diy-agent/agent-tools-contracts bumped from 0.1.4-dev.1 to 0.1.4-dev.2
    * @diy-agent/compaction bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/context bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/jobs bumped from 0.1.3-dev to 0.1.3-dev.1
    * @diy-agent/migration bumped from 0.4.0-dev.1 to 0.4.0-dev.2
    * @diy-agent/model-runtime bumped from 0.1.4-dev.1 to 0.1.4-dev.2
    * @diy-agent/os bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/protocol bumped from 0.3.0-dev.1 to 0.3.0-dev.2
    * @diy-agent/sqlite bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/tools bumped from 0.1.5-dev to 0.1.5-dev.1
    * @diy-agent/work bumped from 0.4.0-dev.1 to 0.4.0-dev.2

## [0.3.0-dev.1](https://github.com/diy-agent/diy/compare/entity-runtime-v0.3.0-dev...entity-runtime-v0.3.0-dev.1) (2026-12-28)


### Features

* **work:** 批次 15 UI 修复 + worker 租约改 Work 级（u78）+ 蜂窝一格=一个 Work ([#1355](https://github.com/diy-agent/diy/issues/1355)) ([f259d25](https://github.com/diy-agent/diy/commit/f259d25ad397f6f8dd2cbfb625915f989eb62343))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/agent-runtime bumped from 0.0.5-dev to 0.0.5-dev.1
    * @diy-agent/agent-tools-contracts bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/migration bumped from 0.4.0-dev to 0.4.0-dev.1
    * @diy-agent/model-runtime bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/protocol bumped from 0.3.0-dev to 0.3.0-dev.1
    * @diy-agent/work bumped from 0.4.0-dev to 0.4.0-dev.1

## [0.3.0-dev](https://github.com/diy-agent/diy/compare/entity-runtime-v0.2.0...entity-runtime-v0.3.0-dev) (2026-12-28)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))
* **work:** Work 级验收 + 进行中 Work 自动挂上下文（u74） ([#1346](https://github.com/diy-agent/diy/issues/1346)) ([13aa63d](https://github.com/diy-agent/diy/commit/13aa63d94511cadc9b181255af3f52f354f76e16))


### Bug Fixes

* **work:** u74 跟进 —— 上下文只留 vars.works + 自动归档 journal/公告 + UI 消费点收口 ([#1348](https://github.com/diy-agent/diy/issues/1348)) ([2891afa](https://github.com/diy-agent/diy/commit/2891afa4e3214be41b65244f50e0c30f49664e71))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from * to 0.1.0-dev
    * @diy-agent/agent-runtime bumped from * to 0.0.5-dev
    * @diy-agent/agent-tools-contracts bumped from * to 0.1.4-dev
    * @diy-agent/compaction bumped from * to 0.1.4-dev
    * @diy-agent/context bumped from * to 0.2.0-dev
    * @diy-agent/jobs bumped from * to 0.1.3-dev
    * @diy-agent/migration bumped from * to 0.4.0-dev
    * @diy-agent/model-runtime bumped from * to 0.1.4-dev
    * @diy-agent/os bumped from * to 0.2.0-dev
    * @diy-agent/protocol bumped from * to 0.3.0-dev
    * @diy-agent/sqlite bumped from * to 0.1.4-dev
    * @diy-agent/tools bumped from * to 0.1.5-dev
    * @diy-agent/work bumped from * to 0.4.0-dev

## 0.2.0

### Minor Changes

- f942db5: **task bot 收敛（批 11 / u43 · PR-A：数据 + 服务）**：迁移 150 —— `work_tasks.owner_bot_id` → 所属项目的 dir bot；加 Work 级覆盖三列（`model_key` / `reasoning_effort` 从原 task bot 粘性回填、`instructions` 不回填）；task bots 软删（保留历史只读）；新表 `chat_focus_work`（dir bot 房的当前聚焦 Work）。`listChats` 不再派生 task 房；`tasks.create` 只写 Work 行（不建 bot / 房）；`tasks.list` / `tasks.focus` / `tasks.update` 支持 Work 覆盖列；旧 task 房 `chat.history` 只读；dir bot 房聚焦 Work 时上下文（`vars.work` + 账本节 + instructions 覆盖提示）与域工具绑定到聚焦 Work（无聚焦给可读错误）；委派 `spawnDelegatedChild` 改查 `work_tasks` 并用 `owner_bot_id`（dir bot）派 worker。
- b3e6fcb: **worker 租约（批 11 / u42 · PR-B）**：委派切流 —— 新委派（`delegation.delegate` / `tasks.spawn`）走 acquire worker 租约（worker bot + Session，不建子 task 账本 / 不建子批 / 不建 delegates 边）；`parentWorkItemId` 必填；迁移 149 给 `work_delegations` 加 `lease_id`（历史行 NULL 只读保留）；收口 / 停止映射到 release / revoke 租约；worker Session 可运行（`chatOf` 解析 `type='worker'`，不进侧栏）。

### Patch Changes

- Updated dependencies [80c435a]
- Updated dependencies [f942db5]
- Updated dependencies [b3e6fcb]
    - @diy-agent/agent@0.0.5
    - @diy-agent/agent-runtime@0.0.4
    - @diy-agent/tools@0.1.4
    - @diy-agent/llm-provider@0.1.4
    - @diy-agent/migration@0.3.0
    - @diy-agent/work@0.3.0
    - @diy-agent/protocol@0.2.0

## 0.1.0

### Minor Changes

- cc6799b: **worker 租约（批 11 / u42 · PR-A）**：新表 `work_worker_leases`（迁移 148）+ `work_items` 三列（`assignee_bot_id` / `deliverable` / `receipt`）；worker bot（`origin=worker` · `parent_bot_id`）+ Session 1:1 WorkItem + fencing token 写校验（acquire / heartbeat / release / revoke / list / reclaimExpired / write）；RPC `workerLeases.*` + agent 工具 `worker_lease_*`。

### Patch Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

- Updated dependencies [3898a9b]
- Updated dependencies [cc6799b]
    - @diy-agent/agent@0.0.4
    - @diy-agent/agent-protocol@0.0.3
    - @diy-agent/agent-runtime@0.0.3
    - @diy-agent/agent-tools-contracts@0.1.3
    - @diy-agent/attachment@0.0.3
    - @diy-agent/code-runtime@0.1.3
    - @diy-agent/compaction@0.1.3
    - @diy-agent/context@0.1.3
    - @diy-agent/protocol@0.1.0
    - @diy-agent/tools@0.1.3
    - @diy-agent/migration@0.2.0
    - @diy-agent/os@0.1.2
    - @diy-agent/sqlite@0.1.3
    - @diy-agent/llm-provider@0.1.3
    - @diy-agent/model-runtime@0.1.3
    - @diy-agent/work@0.2.0

## 0.0.3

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
    - @diy-agent/compaction@0.1.2
    - @diy-agent/kb@0.1.2
    - @diy-agent/migration@0.1.2
    - @diy-agent/protocol@0.0.3
    - @diy-agent/model-runtime@0.1.2
    - @diy-agent/work@0.1.2
    - @diy-agent/os@0.1.1
    - @diy-agent/tools@0.1.2
    - @diy-agent/jobs@0.1.2
    - @diy-agent/sqlite@0.1.2
    - @diy-agent/agent@0.0.3
    - @diy-agent/context@0.1.2
