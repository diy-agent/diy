# @diy-agent/protocol

## [0.3.0-dev.2](https://github.com/diy-agent/diy/compare/protocol-v0.3.0-dev.1...protocol-v0.3.0-dev.2) (2026-12-29)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))
* **work:** Work 级验收 + 进行中 Work 自动挂上下文（u74） ([#1346](https://github.com/diy-agent/diy/issues/1346)) ([13aa63d](https://github.com/diy-agent/diy/commit/13aa63d94511cadc9b181255af3f52f354f76e16))
* **work:** 取消聚焦 Work + Work 活动时间 + Work 级工具显式传 workId（u80/u81/u82） ([#1360](https://github.com/diy-agent/diy/issues/1360)) ([476089e](https://github.com/diy-agent/diy/commit/476089ee498ab7bd27f01f2194912cdebe0961ba))
* **work:** 批次 15 UI 修复 + worker 租约改 Work 级（u78）+ 蜂窝一格=一个 Work ([#1355](https://github.com/diy-agent/diy/issues/1355)) ([f259d25](https://github.com/diy-agent/diy/commit/f259d25ad397f6f8dd2cbfb625915f989eb62343))


### Bug Fixes

* **work:** u74 跟进 —— 上下文只留 vars.works + 自动归档 journal/公告 + UI 消费点收口 ([#1348](https://github.com/diy-agent/diy/issues/1348)) ([2891afa](https://github.com/diy-agent/diy/commit/2891afa4e3214be41b65244f50e0c30f49664e71))

## [0.3.0-dev.1](https://github.com/diy-agent/diy/compare/protocol-v0.3.0-dev...protocol-v0.3.0-dev.1) (2026-12-28)


### Features

* **work:** 批次 15 UI 修复 + worker 租约改 Work 级（u78）+ 蜂窝一格=一个 Work ([#1355](https://github.com/diy-agent/diy/issues/1355)) ([f259d25](https://github.com/diy-agent/diy/commit/f259d25ad397f6f8dd2cbfb625915f989eb62343))

## [0.3.0-dev](https://github.com/diy-agent/diy/compare/protocol-v0.2.0...protocol-v0.3.0-dev) (2026-12-28)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))
* **work:** Work 级验收 + 进行中 Work 自动挂上下文（u74） ([#1346](https://github.com/diy-agent/diy/issues/1346)) ([13aa63d](https://github.com/diy-agent/diy/commit/13aa63d94511cadc9b181255af3f52f354f76e16))


### Bug Fixes

* **work:** u74 跟进 —— 上下文只留 vars.works + 自动归档 journal/公告 + UI 消费点收口 ([#1348](https://github.com/diy-agent/diy/issues/1348)) ([2891afa](https://github.com/diy-agent/diy/commit/2891afa4e3214be41b65244f50e0c30f49664e71))

## 0.2.0

### Minor Changes

- f942db5: **task bot 收敛（批 11 / u43 · PR-A：数据 + 服务）**：迁移 150 —— `work_tasks.owner_bot_id` → 所属项目的 dir bot；加 Work 级覆盖三列（`model_key` / `reasoning_effort` 从原 task bot 粘性回填、`instructions` 不回填）；task bots 软删（保留历史只读）；新表 `chat_focus_work`（dir bot 房的当前聚焦 Work）。`listChats` 不再派生 task 房；`tasks.create` 只写 Work 行（不建 bot / 房）；`tasks.list` / `tasks.focus` / `tasks.update` 支持 Work 覆盖列；旧 task 房 `chat.history` 只读；dir bot 房聚焦 Work 时上下文（`vars.work` + 账本节 + instructions 覆盖提示）与域工具绑定到聚焦 Work（无聚焦给可读错误）；委派 `spawnDelegatedChild` 改查 `work_tasks` 并用 `owner_bot_id`（dir bot）派 worker。
- b3e6fcb: **worker 租约（批 11 / u42 · PR-B）**：委派切流 —— 新委派（`delegation.delegate` / `tasks.spawn`）走 acquire worker 租约（worker bot + Session，不建子 task 账本 / 不建子批 / 不建 delegates 边）；`parentWorkItemId` 必填；迁移 149 给 `work_delegations` 加 `lease_id`（历史行 NULL 只读保留）；收口 / 停止映射到 release / revoke 租约；worker Session 可运行（`chatOf` 解析 `type='worker'`，不进侧栏）。

### Patch Changes

- Updated dependencies [80c435a]
    - @diy-agent/rpc@0.2.4

## 0.1.0

### Minor Changes

- cc6799b: **worker 租约（批 11 / u42 · PR-A）**：新表 `work_worker_leases`（迁移 148）+ `work_items` 三列（`assignee_bot_id` / `deliverable` / `receipt`）；worker bot（`origin=worker` · `parent_bot_id`）+ Session 1:1 WorkItem + fencing token 写校验（acquire / heartbeat / release / revoke / list / reclaimExpired / write）；RPC `workerLeases.*` + agent 工具 `worker_lease_*`。

### Patch Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

- Updated dependencies [3898a9b]
    - @diy-agent/attachment@0.0.3
    - @diy-agent/rpc@0.2.3

## 0.0.3

### Patch Changes

- 补齐 2026-12-22 全量发 npm 之后累积的未发改动（期间合入的 PR 没带 changeset）：#1310 context 重构（provider 化 / deep diff / signal-causes）、#1314 opencode-go 限额 meter + 缓存提示、#1317 Bot 第一模型数据层（migration 146）、#1318 requirement → WorkItem 全量改名（migration 147）、#1299 / #1301–#1305 / #1308 / #1309 等。
- Updated dependencies
    - @diy-agent/rpc@0.2.2
