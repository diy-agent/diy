# @diy-agent/app-diy

## [0.5.0-dev.2](https://github.com/diy-agent/diy/compare/app-diy-v0.5.0-dev.1...app-diy-v0.5.0-dev.2) (2026-12-29)


### Features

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
    * @diy-agent/sqlite bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/agent bumped from 0.1.0-dev.1 to 0.1.0-dev.2
    * @diy-agent/agent-runtime bumped from 0.0.5-dev.1 to 0.0.5-dev.2
    * @diy-agent/agent-tools-contracts bumped from 0.1.4-dev.1 to 0.1.4-dev.2
    * @diy-agent/agent-ui bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/agent-ui-shadcn bumped from 0.1.0-dev.1 to 0.1.0-dev.2
    * @diy-agent/chat-core bumped from 0.1.0-dev.1 to 0.1.0-dev.2
    * @diy-agent/chat-tools bumped from 0.2.0-dev.1 to 0.2.0-dev.2
    * @diy-agent/chat-transport-rpc bumped from 0.2.0-dev.1 to 0.2.0-dev.2
    * @diy-agent/compaction bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/context bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/entity-chat bumped from 0.2.0-dev.1 to 0.2.0-dev.2
    * @diy-agent/entity-runtime bumped from 0.3.0-dev.1 to 0.3.0-dev.2
    * @diy-agent/jobs bumped from 0.1.3-dev to 0.1.3-dev.1
    * @diy-agent/migration bumped from 0.4.0-dev.1 to 0.4.0-dev.2
    * @diy-agent/model-runtime bumped from 0.1.4-dev.1 to 0.1.4-dev.2
    * @diy-agent/protocol bumped from 0.3.0-dev.1 to 0.3.0-dev.2
    * @diy-agent/work bumped from 0.4.0-dev.1 to 0.4.0-dev.2
    * @diy-agent/work-tools bumped from 0.3.0-dev.1 to 0.3.0-dev.2

## [0.5.0-dev.1](https://github.com/diy-agent/diy/compare/app-diy-v0.5.0-dev...app-diy-v0.5.0-dev.1) (2026-12-28)


### Features

* **work:** 批次 15 UI 修复 + worker 租约改 Work 级（u78）+ 蜂窝一格=一个 Work ([#1355](https://github.com/diy-agent/diy/issues/1355)) ([f259d25](https://github.com/diy-agent/diy/commit/f259d25ad397f6f8dd2cbfb625915f989eb62343))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/agent-runtime bumped from 0.0.5-dev to 0.0.5-dev.1
    * @diy-agent/agent-tools-contracts bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/agent-ui-shadcn bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/chat-core bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/chat-tools bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/chat-transport-rpc bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/entity-chat bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/entity-runtime bumped from 0.3.0-dev to 0.3.0-dev.1
    * @diy-agent/migration bumped from 0.4.0-dev to 0.4.0-dev.1
    * @diy-agent/model-runtime bumped from 0.1.4-dev to 0.1.4-dev.1
    * @diy-agent/protocol bumped from 0.3.0-dev to 0.3.0-dev.1
    * @diy-agent/work bumped from 0.4.0-dev to 0.4.0-dev.1
    * @diy-agent/work-tools bumped from 0.3.0-dev to 0.3.0-dev.1

## [0.5.0-dev](https://github.com/diy-agent/diy/compare/app-diy-v0.4.1...app-diy-v0.5.0-dev) (2026-12-28)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))
* **work:** Work 级验收 + 进行中 Work 自动挂上下文（u74） ([#1346](https://github.com/diy-agent/diy/issues/1346)) ([13aa63d](https://github.com/diy-agent/diy/commit/13aa63d94511cadc9b181255af3f52f354f76e16))


### Bug Fixes

* **work:** u74 跟进 —— 上下文只留 vars.works + 自动归档 journal/公告 + UI 消费点收口 ([#1348](https://github.com/diy-agent/diy/issues/1348)) ([2891afa](https://github.com/diy-agent/diy/commit/2891afa4e3214be41b65244f50e0c30f49664e71))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/sqlite bumped from * to 0.1.4-dev
    * @diy-agent/agent bumped from * to 0.1.0-dev
    * @diy-agent/agent-runtime bumped from * to 0.0.5-dev
    * @diy-agent/agent-tools-contracts bumped from * to 0.1.4-dev
    * @diy-agent/agent-ui bumped from * to 0.1.0-dev
    * @diy-agent/agent-ui-shadcn bumped from * to 0.1.0-dev
    * @diy-agent/chat-core bumped from * to 0.1.0-dev
    * @diy-agent/chat-tools bumped from * to 0.2.0-dev
    * @diy-agent/chat-transport-rpc bumped from * to 0.2.0-dev
    * @diy-agent/compaction bumped from * to 0.1.4-dev
    * @diy-agent/context bumped from * to 0.2.0-dev
    * @diy-agent/entity-chat bumped from * to 0.2.0-dev
    * @diy-agent/entity-runtime bumped from * to 0.3.0-dev
    * @diy-agent/jobs bumped from * to 0.1.3-dev
    * @diy-agent/migration bumped from * to 0.4.0-dev
    * @diy-agent/model-runtime bumped from * to 0.1.4-dev
    * @diy-agent/protocol bumped from * to 0.3.0-dev
    * @diy-agent/work bumped from * to 0.4.0-dev
    * @diy-agent/work-tools bumped from * to 0.3.0-dev

## 0.4.1

### Patch Changes

- **启动去阻断（批 16 / #1341 · #1342）**：数据根迁移改为自动执行（不再停在迁移页等点击）、旧实例按实时端口/进程探测并自动杀进程树；DB schema 迁移自动开始 + 失败自动重试，迁移屏不再等「开始迁移」点击；启动失败改为可恢复窗口（重试 / 杀占用进程 / 换端口 / 开日志 / 复制诊断），不再弹框退出；迁移态 finalSnapshot 补齐 autoStart / attempt / maxAttempts 状态字段。

## 0.4.0

### Minor Changes

- f77a88e: **数据根迁移改成迁移页 + 旧 `~/.diy` 整份改名备份（#数据根迁移页）**：

    - 桌面端启动遇到要迁移（旧 `~/.diy2` 有库 / `~/.diy` 是 diy1 旧残留）或两份都有 `diy.db` 时，**不再弹框退出**，而是打开迁移页：页面列出步骤（停旧实例 → 旧 `~/.diy` 改名 `~/.diy1.backup` → `~/.diy2` 搬进 `~/.diy` 且 `diy2.db`→`diy.db` → 重新打开 diy），用户点「开始迁移」后逐步执行并自动重启进主界面；两份都有现行 `diy.db` 时在页面上二选一（另一份改名备份）。
    - 旧 `~/.diy` 不再归档进 `~/.diy2/migration/old-diy`（跨盘会拷贝 71GB 级别数据）：改成**同盘改名** `~/.diy1.backup`，是软链也只改软链本身；旧 `~/.diy2` 搬空后空壳目录删掉。
    - 停旧实例走整棵进程树（Windows 用 `taskkill /T /F`），避免子进程（store-worker）握着库文件挡住改名。
    - CLI：`diy migrate-home` 输出字段 `archived`/`linked` 改为 `backup`；`diy web` 自动迁移覆盖 `cleanup`（旧家没库、新家旧残留 → 改名备份腾空）。
    - 启动早期若判定要迁移，Electron userData 临时放系统 temp 目录，不占着 `~/.diy` 让 Windows 改名失败。

- f942db5: **task bot 收敛（批 11 / u43 · PR-A：数据 + 服务）**：迁移 150 —— `work_tasks.owner_bot_id` → 所属项目的 dir bot；加 Work 级覆盖三列（`model_key` / `reasoning_effort` 从原 task bot 粘性回填、`instructions` 不回填）；task bots 软删（保留历史只读）；新表 `chat_focus_work`（dir bot 房的当前聚焦 Work）。`listChats` 不再派生 task 房；`tasks.create` 只写 Work 行（不建 bot / 房）；`tasks.list` / `tasks.focus` / `tasks.update` 支持 Work 覆盖列；旧 task 房 `chat.history` 只读；dir bot 房聚焦 Work 时上下文（`vars.work` + 账本节 + instructions 覆盖提示）与域工具绑定到聚焦 Work（无聚焦给可读错误）；委派 `spawnDelegatedChild` 改查 `work_tasks` 并用 `owner_bot_id`（dir bot）派 worker。
- 663691b: **task bot 收敛（批 11 / u43 · PR-B：UI）**：Work 页（`/work/<taskId>`：顶栏 #号/标题/状态/owner/项目 · 左目标账本 · 中概览 +「在对话里打开」+ Work 级覆盖编辑 + 历史对话只读分页 · 下诊断 journal/产物）；侧栏项目树下的未关闭行改为 Work 行（来自 `tasks.list`）、历史区列已关闭 Work、置顶只对房生效；dir bot 房（项目页）加「当前聚焦 Work」条（点开 Work 页 / 清除）；旧 `/chat/<taskId>`、`/task/<taskId>` 重定向到 `/work/<taskId>`；`ref:task` / `@n` 引用点击打开 Work 页。
- b3e6fcb: **worker 租约（批 11 / u42 · PR-B）**：委派切流 —— 新委派（`delegation.delegate` / `tasks.spawn`）走 acquire worker 租约（worker bot + Session，不建子 task 账本 / 不建子批 / 不建 delegates 边）；`parentWorkItemId` 必填；迁移 149 给 `work_delegations` 加 `lease_id`（历史行 NULL 只读保留）；收口 / 停止映射到 release / revoke 租约；worker Session 可运行（`chatOf` 解析 `type='worker'`，不进侧栏）。

### Patch Changes

- 1f52892: **内容更新硬化（#244）**：integrity 缺失/格式不认识/算法不支持（收紧到 sha512/sha256）一律拒绝安装（元数据坏则换下一个 registry）；服务端启动发现库里有当前代码不认识的迁移记账（内容回滚后库比代码新）时拒绝启动并落可读错误给壳展示，壳侧失败回滚指针并重启旧内容、错误文案写清回滚结果（复用迁移前自动备份）；自写 ustar 解包补安全边界（symlink/hardlink/特殊类型/重复/截断/超长路径/数量与体积上限 fail closed，pax global 显式忽略，pax path/size 单条目生效，mode 去 setuid/setgid/sticky）。
- f02d9f7: **本机服务访问校验（批 13 / u48）**：diy 本机 HTTP / WS 服务（生产入口、dev 入口、`/rpc` upgrade、迁移态）统一加 Host / Origin 白名单（只接受 `127.0.0.1` / `localhost` / `[::1]` 且端口等于本连接实际监听端口；有 Origin 时必须同源，无 Origin 放行；不加 token），拒绝回 403；所有响应加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer` 与 CSP（`frame-ancestors 'none'` / `base-uri 'none'` / `object-src 'none'` 等）；`/api/open-directory` 收紧为只允许数据根、项目 / 任务目录（含 `~/` 展开）、应用 / 仓库目录与技能目录内的路径，越界回 403。
- 80c435a: **公开仓私有信息清理（批 13 / u47）**：发版工作流与文档去掉私有域名 / 对象存储账户端点 / 桶名，改为 secret 注入与泛称；`DIR_SUGGESTIONS` 不再内置具体本机仓库路径（改为空数组，由用户自行填写）；文档、测试夹具与注释中的私有仓库名、本机用户名路径改占位或通用名称。
- Updated dependencies [80c435a]
- Updated dependencies [f942db5]
- Updated dependencies [663691b]
- Updated dependencies [b3e6fcb]
    - @diy-agent/agent@0.0.5
    - @diy-agent/agent-runtime@0.0.4
    - @diy-agent/log@0.1.4
    - @diy-agent/rpc@0.2.4
    - @diy-agent/llm-provider@0.1.4
    - @diy-agent/agent-ui@0.0.5
    - @diy-agent/entity-chat@0.1.0
    - @diy-agent/ui-shadcn@0.1.3
    - @diy-agent/workbench-shell@0.1.4
    - @diy-agent/migration@0.3.0
    - @diy-agent/work@0.3.0
    - @diy-agent/protocol@0.2.0
    - @diy-agent/entity-runtime@0.2.0
    - @diy-agent/chat-transport-rpc@0.1.0
    - @diy-agent/delegation@0.2.0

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
