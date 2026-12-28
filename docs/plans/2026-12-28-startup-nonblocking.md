# 启动去阻断：数据根迁移自动化 + DB 迁移自动开始 + 启动失败可恢复（2026-12-28）

> 状态：定稿 · 2026-12-28 · 批 16（u56 设计+全量 review / u57 数据根迁移自动化 / u58 DB 迁移自动化 / u59 启动失败可恢复化）
> 现场来源：c-vn7（Windows）0.4.0 启动受阻（@cops 调查后转交）；用户诉求见 §0。

## 0. 现场与诉求

c-vn7 现场（只读核查）：

- `C:\Users\chen\.diy` 原是指向 `D:\.diy` 的 junction（diy1 残留，只有 675KB 的 `diy2.db`）；真数据在 `~/.diy2`（111MB `diy2.db`）。
- 启动先弹 Electron「数据根迁移」页，点「开始迁移」报错（只有红字），且找不到/杀不掉旧实例。
- CLI `migrate-home` 迁成功后，服务又停在 DB 迁移页（schema 137/150 缺 13 条），必须点「开始迁移」；迁移屏整页替换工作台 →「agent 咋没了」。

用户诉求（原话要点）：

1. 阻拦式流程要解决掉：不能阻止用户使用，不能停到那里只报错。
2. 不能依赖残存配置/记录做判断，也不能做阻止式判断；要用端口等健壮的实时信息判断。
3. 必须能杀掉旧程序，否则报「关掉它后重试」用户连程序都找不到。
4. agent 不能没了（迁移过程中/未完成时工作台与 agent 可用，或自动迁完不挡）。
5. 系统 review 所有阻碍性 UI 流程。

## 1. 全量 review：所有阻碍性 UI / 启动路径

| # | 位置 | 现在的行为 | 阻断性 | 本轮处理 |
|---|---|---|---|---|
| A1 | `pkgs.ts/app/diy/src/index.ts` preReady → `runMigrationGate`（`src/migrate.ts`） | 需要数据根迁移时另开迁移页窗口，必须点「开始迁移」；关窗 = 退出；失败只红字 | 阻断 | u57：改自动迁移（无页、无按钮、自动重试），失败走 u59 恢复窗 |
| A2 | `src/migrate.ts` `executeMigration` + `planHomeMigration`（`diy-runtime/src/home-migrate.ts`） | `livePids` 来自 `liveLegacyInstances` → 只读 registry JSON（残存记录）；杀不掉只抛「关掉它后重试」 | 阻断 / 误判 | u57：实时端口扫描 `/api/info` 判活 + 自动杀进程树 + 复核 + 重试；registry 只作候选端口线索 |
| A3 | `home-migrate.ts` `conflict`（两家都有 `diy.db`） | 报错/迁移页让人选 | 阻断 | u57：非阻断策略 —— 保留现有 target，旧 `~/.diy2` 整份改名 `~/.diy2.backup[-ts]`（不删不猜，数据不丢），记日志说明 |
| A4 | `src/index.ts` 顶部 `earlyMigrating` → userData 放 `tmp/diy-migrate-user-data` | userData 变了，Electron 单实例锁对正常实例失效 | 隐患 | u57：只在「target 会被改名」（ready/cleanup）时改 tmp；conflict 不改（锁继续有效） |
| A5 | `src/migrate-page-html.ts` / `preload.ts` `diyMigrate` | 迁移页 + IPC | 阻断 UI | u57：整段删除（无页面） |
| B1 | `apps/diy/server/index.ts` `probeMigration.pending` → `createMigrateModeApp`；`migrationPlan` 迁移态只服务 `/api/migrate/*` | 等点「开始迁移」（idle）才起迁移子进程 | 阻断 | u58：迁移态 app 创建即自动 `start()`；POST start 幂等 |
| B2 | `pkgs.ts/app/diy-maintenance/src/migrate-mode.ts` 失败只广播 error | 红字 + 手动重点 | 阻断 | u58：自动重试（最多 2 次退避）；失败带可操作恢复（重试/看日志/看详情） |
| B3 | `apps/diy/src/main.tsx` `Root` `mode==='migrate'` → `<MigrationScreen />` 整页替换 | 迁移屏占满整页，工作台/agent 消失 | 阻断 | u58：自动开始（通常秒级自动进主界面）；迁移屏改为「自动迁移进度」+ 保留迁移助手（agent 可用）；不再要求点击 |
| B4 | `src/workbench/MigrationScreen.tsx` idle 显示「开始迁移」按钮；状态读取失败/数据缺失无兜底 | 等点击；无超时 | 阻断 | u58：进屏自动开始；失败给「重试迁移 / 重新加载 / 日志」；SSE 重连补发事件历史 |
| B5 | `MigrationScreen` 进度事件不可重放（热刷新/重进丢步骤） | 看起来卡住 | 体验 | u58：服务端存最近事件，SSE 连上先补发 |
| C1 | `pkgs.ts/app/app-shell/src/index.ts` catch → `dialog.showErrorBox` + `app.exit(1)` | 任何启动失败都弹框退出，无恢复动作 | 阻断 | u59：`onStartupError` 钩子 + 重试循环；diy 提供恢复窗（重试/结束占用进程/换端口重试/打开数据根/打开日志/复制诊断） |
| C2 | `apps/diy/server/index.ts` `newerDatabaseErrorOf` → exit 78 + `startup-error.json` | 壳读到原因后弹框退出 | 阻断（安全拒绝） | u59：保留安全拒绝，但落到恢复窗（重试/打开备份与数据根/复制诊断），不是红字退出 |
| C3 | `apps/diy/server/index.ts` `alreadyRunning` / `badStartup` EADDRINUSE → exit 1 | 端口被别的数据根占着就退出 | 阻断 | u59：恢复窗给「换端口重试」（`--port 0`）；`probeMine` 扫描兜底发现同 home 活实例（复用而不是起第二个） |
| D1 | `diy-runtime/src/probe.ts` `probeMine` 只看 `app.port` 记录 | 记录缺失/过时发现不了活实例 | 误判 | u57：候选端口 = 记录 + 配置端口 + 实例线索，身份一律 `/api/info` 自报 home；缺口时做有界端口扫描 |
| D2 | `diy-cli/src/web.ts` `settleHomeMigration` / `autoMigrateHome` | `legacy-live` 报错让手动停；`conflict` 报错 | 阻断（CLI） | u57：与桌面端共用 `autoSettleHomeMigration`（自动停旧实例 + 自动迁移） |
| D3 | `pkgs.ts/app/diy/src/index.ts` `applyContentUpdate` 复用外部实例时抛「请手动重启」 | 内容更新被挡 | 次要 | 不在本轮（记录）；u59 恢复窗可重试/打开日志 |
| E1 | `apps/diy/src/main.tsx` `mode === 'loading'` 返回 `null` | 空白首屏 | 体验 | u58：加载态渲染轻量 splash（不空白） |
| E2 | `migrate-gate.ts` `probeGateMode` 失败返回 null；轮询失败静默保持 | 服务没起来时停在现状 | 体验 | u58：`probeGateMode` 加超时（5s）；`loading` 超时后仍按 `ready` 兜底（现有行为）；轮询保留 |
| E3 | `apps/diy/src/workbench/MigrationScreen.tsx` state fetch 无 catch 超时 | 网络卡住永久「读取库状态…」 | 体验 | u58：加 8s 超时并显示重试 |
| E4 | `home-migrate.ts` `needsHomeMigrationSync` 对 conflict 也返回 true | 单实例锁失效（同 A4） | 隐患 | u57：同 A4 |

本轮**不做**：

- 内容更新的「复用外部实例需手动重启」改成自动接管（u59 后已有恢复窗，留待后续）。
- CLI `migrate-home` / `stop` 的 prod 守卫语义不改。
- 不做「迁移过程中主工作台可读写旧库」——旧 schema 不能安全服务业务 API；用「自动开始、默认秒级完成、迁移进度不占整页时也保留迁移助手」满足「不挡」。DB 迁移大库耗时长的场景，页面显示进度 + 迁移助手（文件/命令工具）仍可用。

## 2. 方案

### 2.1 不变量

1. **不做残存记录判活**：`app.port` / registry JSON / 旧文件只当「候选线索」；身份一律用实时 `GET /api/info`（自报 `home` / `pid` / `port`）确认。迁移判据仍是真实文件系统（库文件在不在）。
2. **不停在等点击 / 只报错**：启动路径每一步自动执行 + 有限次自动重试；用户不需要点任何按钮。
3. **杀得掉旧程序**：拿 `/api/info` 给的 pid 走 `os.killOwned`（Windows `taskkill /T /F`；POSIX 进程组 SIGTERM→SIGKILL），杀后复核 pid 与 `/api/info`；失败重试并给出可操作恢复。
4. **不丢数据**：迁移前备份（改名不拷贝）；conflict 不删任何一份（改名备份）。
5. **失败可恢复**：Electron 壳启动失败不再 `showErrorBox` 退出，开恢复窗给动作；DB 迁移失败自动重试 + 页面给重试/日志/重新加载。

### 2.2 u57 数据根迁移自动化 + 旧实例实时清理

**`@diy-agent/diy-runtime`**

- `probe.ts`：
  - `scanDiyInstances(opts)`：对候选端口并发 `GET /api/info`（带超时 + 总预算），只认 `app==='diy'` 的回包；返回 `{ pid, port, home, ... }`。
  - `findHomeInstances(homes, opts)`：`homes` 的路径归一（`samePath`）过滤；候选端口 = 显式 `hintPorts` + 各 home 的 `app.port` 线索 + 缺省 5192 + 有界扫描区间（缺省 5000–6000，总预算 ~1.5s）；**身份只认 `/api/info`**。
  - `probeMine(config, opts?)`：先探记录端口 → 再探配置端口 → 仍无则用有界扫描找同 home 实例（`opts.scan === false` 可关，便于测试/特殊路径）。
- `home-migrate.ts`：
  - `LiveInstance` / `discoverHomeInstances`（可注入 `scan`，单测不碰网络）。
  - `stopLiveInstances(instances, opts)`：逐个 `stopPidTree`（默认实现）+ 复核 `isPidAlive` / rediscover；带重试；返回 `{ stopped, remaining }`。
  - `autoSettleHomeMigration(opts)`：桌面端与 CLI 共用的自动迁移入口：
    - `none` → `{ kind: 'none' }`
    - `conflict` → `retireLegacyHome`（旧 `~/.diy2` 改名 `~/.diy2.backup[-ts]`），保留现有 `~/.diy`；`notes` 说明。不阻断、不删数据。
    - `ready` / `cleanup` → 循环（缺省 3 次）：实时发现 legacy/target 上的 diy 活实例 → 自动杀进程树 → 复核 → `migrateHome`；文件被占用/权限失败 → 退避重试。成功返回 `{ kind: 'migrated', ... }`；重试用尽返回 `{ kind: 'failed', error, code?, livePids? }`（不抛）。
  - `autoMigrateHome` 保留兼容：内部委托新逻辑（活实例自动停；conflict 自动保留现有）；`blocked` 仅在失败时返回。
  - `needsHomeMigrationSync`：`targetHasCurrentDb` 时返回 false（conflict 不改 target，单实例锁不失效）；`ready`/`cleanup` 仍 true（userData 挪 tmp 以免 Windows 锁住 `~/.diy` 改名）。

**Electron 壳 (`pkgs.ts/app/diy`)**

- 删除 `src/migrate.ts` 迁移页窗口流程与 `src/migrate-page-html.ts`，删除 preload 的 `window.diyMigrate`。
- `preReady` 里调用 `autoSettleHomeMigration({ home: earlyHome })`：`notes` 进日志；`migrated` 继续启动；`failed` 抛错 → 进 u59 恢复窗（可重试）。
- 不再需要 `'cancel'` 退出路径。

**CLI (`pkgs.ts/app/diy-cli`)**

- `settleHomeMigration`（`diy web`）：改用 `autoSettleHomeMigration`（自动停旧实例、自动迁移）；失败抛带 code 的错误（保持 `--restart` 兼容）。
- `instance migrate-home`：保留 dry-run / 显式执行语义，停实例改为实时发现（同 home + 旧家）而不是只读 registry。

### 2.3 u58 DB 迁移自动化 + 迁移期不挡

- `createMigrateModeApp`：
  - 新增 `autoStart`（缺省 true）：创建后立即 `start()` 起迁移子进程，不等 `/api/migrate/start`。
  - `start()` 幂等（已在跑/已成功 → 返回 false 不报错）；POST `/api/migrate/start` 始终 202 `{ ok: true }`。
  - 失败自动重试：子进程非 0 退出 → 最多 2 次退避重试（600ms / 1800ms），状态里带 `attempt` / `maxAttempts`；重试用尽后停在 failed（不改库，worker 已回滚备份）。
  - SSE `/api/migrate/events` 连接先补发最近事件（`history` 环形缓存），热刷新/后连不丢进度。
  - `/api/migrate/state` 增加 `autoStart` / `attempt` / `maxAttempts` 字段。
- `apps/diy/src/main.tsx`：
  - `loading` 态渲染轻量 splash（「正在启动 diy…」），不再 `return null`。
  - `migrate` 态仍渲染 `MigrationScreen`（自动开始、自动进入主界面；保留迁移助手）。
- `MigrationScreen.tsx`：
  - 进屏自动开始（state 有 pending 且未运行 → 连 SSE + POST start；服务端已自动在跑时只连 SSE 听进度）。
  - 去掉 idle「开始迁移」等点击态；标题「正在自动迁移数据库…（完成后自动进入工作台）」；失败自动重试期间显示「重试中 (n/2)」；重试用尽显示可操作卡片：重试迁移 / 重新加载页面 / 展开日志与详情 / 迁移助手。
  - `/api/migrate/state` 请求加超时（8s）与失败重试按钮。
- `scripts/check-migration-gate.mjs`：适配自动开始（不再 POST start；断言自动迁移到 ready；保留空窗 / 真缺一条场景）。

### 2.4 u59 启动失败可恢复化

- `app-shell`：
  - 新增 `onStartupError({ error, message, attempt }) => Promise<'retry' | 'quit'>` 钩子。
  - `launchAppShell` 把启动主流程（锁 → preReady → whenReady → 建窗 → probe/start → openWindow）包进重试循环（最多 6 次）；失败时收掉自有 server / 窗口，调用钩子；`'retry'` 重跑，`'quit'` 退出。未给钩子保持旧行为（showErrorBox + exit 1）。
- diy (`pkgs.ts/app/diy/src/recovery.ts` + `recovery-page-html.ts`)：
  - 恢复窗（Electron `BrowserWindow` + 静态 HTML + preload IPC）显示错误正文与诊断信息，按钮：
    - 重试启动（返回 'retry'）
    - 结束占用进程（实时发现本 home / 配置端口上的 diy 实例并杀进程树，结果显示在窗内）
    - 换端口重试（`overrides = { ...overrides, port: 0 }`，返回 'retry'）
    - 打开数据根 / 打开日志（`shell.openPath`）
    - 复制诊断（`clipboard`）
    - 退出
  - 关窗 = 退出。
- `startServer` 失败原因（`startup-error.json` / 子进程退出 / 超时）继续抛给恢复窗展示；`newerDatabaseErrorOf` 的安全拒绝保留（文案给恢复动作）。

## 3. 验收场景（逐条证据）

1. 旧 `~/.diy2` 有数据 + `~/.diy` 是旧残留/junction：启动不点任何按钮、不跑 CLI → 自动完成数据根迁移 + DB 迁移 + 进主界面，agent 可用。
2. 旧实例在跑（含记录缺失 / 端口不在 app.port）：启动新 app → 实时端口发现 + 杀进程树 → 迁移成功不报错。
3. 模拟迁移失败（文件被占用/只读）：自动重试；用尽后给可操作恢复窗/重试按钮，不停在红字页。
4. c-vn7 现场：数据根 `C:\Users\chen\.diy`（`diy.db` 150/150）、旧备份 `~/.diy1.backup`；无 diy 进程在跑（只读核查）。

## 4. 测试与演练

- 单测：`home-migrate.test.ts`（自动迁移 / 实时发现 / 杀旧 / 重试 / conflict 保留 / 失败形状）、`probe`（扫描 + 身份校验）、`migrate-gate`、`migration-mode`（自动开始 / 重试 / 幂等 / SSE 历史）、`app-shell`（重试循环 / onStartupError）、`diy` recovery / shell。
- 端到端：`scripts/check-migration-gate.mjs`（产物态自动迁移到 ready）。
- 迁移面改动（如碰到 `entity-runtime/src/db.ts` / 迁移文件）→ `./sha.sh migrate checksums` + `./sha.sh migrate verify`；不动迁移文件则只需 `check all`。
- 收尾：`./sha.sh check all` + `./sha.sh build-pkgs` EXIT 0。
