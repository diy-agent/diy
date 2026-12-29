# @diy-agent/entity-chat

## [0.2.0-dev.2](https://github.com/diy-agent/diy/compare/entity-chat-v0.2.0-dev.1...entity-chat-v0.2.0-dev.2) (2026-12-29)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))
* **work:** Work 级验收 + 进行中 Work 自动挂上下文（u74） ([#1346](https://github.com/diy-agent/diy/issues/1346)) ([13aa63d](https://github.com/diy-agent/diy/commit/13aa63d94511cadc9b181255af3f52f354f76e16))
* **work:** 取消聚焦 Work + Work 活动时间 + Work 级工具显式传 workId（u80/u81/u82） ([#1360](https://github.com/diy-agent/diy/issues/1360)) ([476089e](https://github.com/diy-agent/diy/commit/476089ee498ab7bd27f01f2194912cdebe0961ba))
* **work:** 批次 15 UI 修复 + worker 租约改 Work 级（u78）+ 蜂窝一格=一个 Work ([#1355](https://github.com/diy-agent/diy/issues/1355)) ([f259d25](https://github.com/diy-agent/diy/commit/f259d25ad397f6f8dd2cbfb625915f989eb62343))


### Bug Fixes

* **work:** u74 跟进 —— 上下文只留 vars.works + 自动归档 journal/公告 + UI 消费点收口 ([#1348](https://github.com/diy-agent/diy/issues/1348)) ([2891afa](https://github.com/diy-agent/diy/commit/2891afa4e3214be41b65244f50e0c30f49664e71))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent-ui bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/agent-ui-shadcn bumped from 0.1.0-dev.1 to 0.1.0-dev.2
    * @diy-agent/chat-core bumped from 0.1.0-dev.1 to 0.1.0-dev.2
    * @diy-agent/chat-transport-rpc bumped from 0.2.0-dev.1 to 0.2.0-dev.2
    * @diy-agent/context bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/protocol bumped from 0.3.0-dev.1 to 0.3.0-dev.2

## [0.2.0-dev.1](https://github.com/diy-agent/diy/compare/entity-chat-v0.2.0-dev...entity-chat-v0.2.0-dev.1) (2026-12-28)


### Features

* **work:** 批次 15 UI 修复 + worker 租约改 Work 级（u78）+ 蜂窝一格=一个 Work ([#1355](https://github.com/diy-agent/diy/issues/1355)) ([f259d25](https://github.com/diy-agent/diy/commit/f259d25ad397f6f8dd2cbfb625915f989eb62343))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent-ui-shadcn bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/chat-core bumped from 0.1.0-dev to 0.1.0-dev.1
    * @diy-agent/chat-transport-rpc bumped from 0.2.0-dev to 0.2.0-dev.1
    * @diy-agent/protocol bumped from 0.3.0-dev to 0.3.0-dev.1

## [0.2.0-dev](https://github.com/diy-agent/diy/compare/entity-chat-v0.1.0...entity-chat-v0.2.0-dev) (2026-12-28)


### Features

* **ui:** 新 Work 模型 UI 重设计（批 15 / lab：bot 导航去 Work 子项 · 蜂窝状态 · Work 面板 · 流内工作事件卡 · worker 会话抽屉） ([#1339](https://github.com/diy-agent/diy/issues/1339)) ([e916e3f](https://github.com/diy-agent/diy/commit/e916e3f080bd69dee538d8f35b9b46ba8b7242c9))
* **work:** Work 级验收 + 进行中 Work 自动挂上下文（u74） ([#1346](https://github.com/diy-agent/diy/issues/1346)) ([13aa63d](https://github.com/diy-agent/diy/commit/13aa63d94511cadc9b181255af3f52f354f76e16))


### Bug Fixes

* **work:** u74 跟进 —— 上下文只留 vars.works + 自动归档 journal/公告 + UI 消费点收口 ([#1348](https://github.com/diy-agent/diy/issues/1348)) ([2891afa](https://github.com/diy-agent/diy/commit/2891afa4e3214be41b65244f50e0c30f49664e71))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @diy-agent/agent-ui bumped from * to 0.1.0-dev
    * @diy-agent/agent-ui-shadcn bumped from * to 0.1.0-dev
    * @diy-agent/chat-core bumped from * to 0.1.0-dev
    * @diy-agent/chat-transport-rpc bumped from * to 0.2.0-dev
    * @diy-agent/context bumped from * to 0.2.0-dev
    * @diy-agent/protocol bumped from * to 0.3.0-dev

## 0.1.0

### Minor Changes

- 663691b: **task bot 收敛（批 11 / u43 · PR-B：UI）**：Work 页（`/work/<taskId>`：顶栏 #号/标题/状态/owner/项目 · 左目标账本 · 中概览 +「在对话里打开」+ Work 级覆盖编辑 + 历史对话只读分页 · 下诊断 journal/产物）；侧栏项目树下的未关闭行改为 Work 行（来自 `tasks.list`）、历史区列已关闭 Work、置顶只对房生效；dir bot 房（项目页）加「当前聚焦 Work」条（点开 Work 页 / 清除）；旧 `/chat/<taskId>`、`/task/<taskId>` 重定向到 `/work/<taskId>`；`ref:task` / `@n` 引用点击打开 Work 页。

### Patch Changes

- 80c435a: **公开仓私有信息清理（批 13 / u47）**：发版工作流与文档去掉私有域名 / 对象存储账户端点 / 桶名，改为 secret 注入与泛称；`DIR_SUGGESTIONS` 不再内置具体本机仓库路径（改为空数组，由用户自行填写）；文档、测试夹具与注释中的私有仓库名、本机用户名路径改占位或通用名称。
- Updated dependencies [80c435a]
- Updated dependencies [f942db5]
- Updated dependencies [663691b]
- Updated dependencies [b3e6fcb]
    - @diy-agent/agent-ui@0.0.5
    - @diy-agent/ui-shadcn@0.1.3
    - @diy-agent/protocol@0.2.0
    - @diy-agent/chat-transport-rpc@0.1.0

## 0.0.4

### Patch Changes

- 3898a9b: **diy2 词汇全量清理（统一 diy）**：包/目录 `app-diy2 → app-diy`、`diy2-* → diy-*`；span 名 `diy.*`、metrics 前缀 `diy_*`、RPC 前缀 `diy`、环境变量 `DIY2_* → DIY_*`；数据根库文件 `diy2.db → diy.db`（起服务时 `adoptLegacyDbFileName` 自动改名，含 -wal / -shm）；迁移常量里保留旧名识别历史数据。

    **壳 / 内容分层更新**：内容包 `@diy-agent/app-diy` 从 npm registry 更新（并发探测 npmmirror / npmjs 取最快，`DIY_UPDATE_REGISTRY` 可覆盖）→ 下载校验后解到 `<home>/runtime/app-<ver>/` 并切 `current.json` 指针 → 停 server → 新入口起 server → 刷新窗口（不重启壳）；首次安装内嵌快照兜底，失败回滚旧指针。preload 暴露 `window.diyContentUpdater`；应用内新增「设置 → 更新」页。`@diy-agent/app-diy` 与 `@diy-agent/diy` 版本线 linked 同步 bump。

- Updated dependencies [3898a9b]
- Updated dependencies [cc6799b]
    - @diy-agent/agent-client@0.0.3
    - @diy-agent/agent-protocol@0.0.3
    - @diy-agent/context@0.1.3
    - @diy-agent/protocol@0.1.0
    - @diy-agent/agent-ui@0.0.4
    - @diy-agent/agent-ui-shadcn@0.0.4
    - @diy-agent/chat-core@0.0.4
    - @diy-agent/chat-transport-rpc@0.0.4
    - @diy-agent/cost-monitor@0.0.4
    - @diy-agent/ui-shadcn@0.1.2

## 0.0.3

### Patch Changes

- 补齐 2026-12-22 全量发 npm 之后累积的未发改动（期间合入的 PR 没带 changeset）：#1310 context 重构（provider 化 / deep diff / signal-causes）、#1314 opencode-go 限额 meter + 缓存提示、#1317 Bot 第一模型数据层（migration 146）、#1318 requirement → WorkItem 全量改名（migration 147）、#1299 / #1301–#1305 / #1308 / #1309 等。
- Updated dependencies
- Updated dependencies [4afc227]
    - @diy-agent/protocol@0.0.3
    - @diy-agent/agent-ui@0.0.3
    - @diy-agent/agent-ui-shadcn@0.0.3
    - @diy-agent/chat-core@0.0.3
    - @diy-agent/chat-transport-rpc@0.0.3
    - @diy-agent/cost-monitor@0.0.3
    - @diy-agent/context@0.1.2
