# 页面桥可靠性重做（批 8 / 2026-12-23）

> 状态：草稿

> 症状：页面明明开着，页面助手却反复报「页面没有响应（页面没打开 / 页面桥没连上 / 不在前台）」；
> 页面助手自己的浮窗挡住列表项还要人手工拖开。调查（批 7）定位到根因，这里做全面重做。

## 1. 根因（调查结论）

1. **可见性只在 poll 发起那一刻采样**：客户端 `usePageBridge` 每次循环才读一次
   `document.visibilityState`，一条 poll 挂 10s（`pollTimeoutMs=10_000`）；
   切回标签页时旧的 `visible=0` poll 还挂着 → 服务端 `deliverable()` 不放行 → 空窗最长 10s。
   而工具超时是 8s（`createPageTools` 缺省、`api.page.*` 也是 8000）—— `8s < 10s` ⇒ 必然误报。
   实测日志（lab）：`read_page` 6339ms 才成功（在等空窗走完），32 秒后的 `page.snapshot` 8.0s 超时。
2. **反向竞态**：切走时旧标签页的 `visible=1` poll 还挂着（最多 10s），`activeTabId` 还是它 →
   命令会被投给已隐藏的旧标签页（后台 JS 照跑，静默操作错页）。
3. **单命令串行**：页面轮询循环 `await` 完命令才回包再 poll；`page.eval` / 需确认的能力
   会等用户点确认（最长 60s）→ 这期间轮询停摆，并发的 `read_page` 8s 超时。
4. **多窗口都 visible 无焦点判据**：`activeTabId` 只按「最近一次 visible poll」猜。
5. **错误不可诊断**：没连接 / 在后台 / 已送达没回包 / 能力不支持 共用一句话。
6. **浮窗遮挡**：页面助手是 `fixed z-40` 浮层，`obstructionOf` 认出来只报错，不避让。

## 2. 设计

### 2.1 服务端：按标签页登记状态（不再是 poll 快照）

- `PagePollOptions` 增加 `focused?: boolean`；`poll()` 每次把 `{ visible, focused, caps, lastSeenAt }`
  写进按 `tabId` 的登记表。**同一标签页来了新 poll，旧 waiter 立刻结算**（不留两个）。
- 路由活跃页 `activeTab()`：前台可见里**有焦点的优先**；没有焦点再取最近 poll 的。
  命令只投给活跃页；后台/非活跃页的 waiter 不可投递（保持多标签安全）。
- 标签页 25s 没 poll 视为断开（`TAB_STALE_MS`）。
- 未回包超时分类（`cause.code` + `cause.diagnostics`）：
  - `page-bridge/no-page`：没有页面连着页面桥
  - `page-bridge/page-hidden`：有标签页连着但都不在前台
  - `page-bridge/tab-not-polling`：前台页在线但此刻没有 poll 在等（刷新/加载间隙）
  - `page-bridge/capability-missing`：前台页没报这条命令需要的能力（旧页面 / eval 开关没开）
  - `page-bridge/no-reply`：命令已送达某标签页但超时没回包（执行中 / 等确认）
  - `page-bridge/too-busy`：在途命令上限（`MAX_IN_FLIGHT = 32`）
  消息仍以「页面没有响应：」开头，后带人话原因与计数（标签页 / 前台 / 排队）。
- `status()` + `GET /api/page/status`：诊断口（tabs / activeTabId / queued / inFlight / waitingPolls）。
- 缺省命令超时 `PAGE_COMMAND_TIMEOUT_MS = 12_000`（≥ 一个轮询周期 10s + 余量），
  工具与 `api.page.*` 都用它；`callCapability`（60s）与 `evalPage`（requested + 1.5s）保持自己的预算。

### 2.2 客户端：可见性/焦点即时生效 + 轮询与执行解耦

- 每条 poll 用独立 `AbortController`；监听 `visibilitychange` / `focus` / `blur`：
  事件一来**立刻 abort 当前 poll 并按最新状态重发**（URL 带 `visible` + `focused`）。
- 领到命令**不 await**：`void handleCommand(...)` 后台执行，轮询立刻继续领下一条
  （长命令 / 等确认不再挡住其它命令）。回包失败重试一次。
- 隐藏态 poll 不再拖 10s：可见性变化立即换新 poll。

### 2.3 页面助手浮窗自动避让

- 新模块 `page-assistant-avoid`：`blockedByPageAssistant`（采样命中落在
  `[data-page-assistant-root]`）、`hidePageAssistantOverlay`（opacity 0 + pointer-events none，恢复函数）。
- `page.act`（`actOn`）：目标被助手挡住 → 先避让、等两帧、再走遮挡校验并执行，`finally` 恢复。
- `page.guide`：任一步目标被助手挡住 → 指路期间隐藏助手，关闭 / 自动消失 / 下一次指路时恢复。

## 3. 改动文件

- `pkgs.ts/app/diy2-runtime/src/page-bridge.ts`（服务端桥）：tab 登记 / activeTab / 分类诊断 / status / 超时常量。
- `pkgs.ts/app/diy2-runtime/src/page-tools.ts`：缺省超时 `PAGE_COMMAND_TIMEOUT_MS`。
- `pkgs.ts/ui/agent-ui/src/page-bridge.ts`：可见性/焦点即时重报、并发分派、回包重试。
- `pkgs.ts/ui/agent-ui/src/page-assistant-avoid.ts`（新）：避让约定。
- `pkgs.ts/ui/agent-ui/src/page-guide.ts`：指路期间避让。
- `pkgs.ts/ui/agent-ui/src/index.ts`：导出。
- `apps/diy2/server/app.ts`：`/api/page/poll` 透传 `focused`；新增 `GET /api/page/status`；命令超时用常量。
- `pkgs.ts/app/diy2-maintenance/src/migrate-mode.ts`：同样透传 `focused` + 常量。

## 4. 验证

- 单测：`pkgs.ts/app/diy2-runtime/tests/page-bridge.test.ts`（可见性新 poll 立刻领命令、
  hidden → page-hidden、focused 优先、no-reply 诊断、capability-missing、并发在途）。
- `pkgs.ts/ui/agent-ui/tests/page-bridge-hook.test.tsx`（visibilitychange 立刻重发；
  cap.call 等确认时下一条命令照常领走回包）、`page-assistant-avoid.test.ts`。
- 集成：`apps/diy2/tests/page-api.test.ts`（`/api/page/status`）。
- lab 真浏览器实跑（60380）：标签页切走/切回后命令立刻可达；浮窗挡住列表项时 `act_page` 自动避让成功。
