# diy2 web 拆包调研：入口包瘦成 apps 装配壳，其余 lib 化（2026-12-22）

> 状态：草稿（调研 / 方案；本轮只读，未改任何产品代码）。

输入：用户裁「diy2 web 拆包 —— 只留壳子作为 web 的 apps 装配器，入口包只该含几个配置入口文件作为启动器」。
做法：只读统计 `apps/diy2`（= `diy2 web` 那个入口包 `@diy-agent/app-diy2`）的目录、行数、import 方向，
对照 `docs/ui-architecture.md` §2（`apps/<app>/` 只装配不写业务 UI）与现有 `pkgs.ts/*` 包布局，给出拆分方案。

## 0. 结论

1. **入口包已经不是「装配器」了**：`apps/diy2` 一个包里有源码 29,712 行（95 文件）+ 测试 14,147 行（90 文件）。
   其中 `server/` 19,499 行 65 个平铺文件、`src/` 10,213 行（workbench 6,418 + cli 2,642 + 入口/库 1,153）。
   业务、观测、维护、迁移、CLI、整套设置页面全在 app 目录里 —— 改一处要整包跑 tsc/测试，是新功能开发的摩擦点。
2. **拆法**：按「领域内聚 + 依赖单向」拆成 **10 个 lib 包**（服务端 6 + CLI 1 + web UI 3），
   新一级目录 `pkgs.ts/app/`（app 专属的服务端库），UI 侧照旧 `pkgs.ts/ui/`。
   `apps/diy2` 只剩 **10 个入口/配置文件**（约 1.6k 行，其中一半还是 lab 页）。
3. **顺序**：先解 `src/cli ↔ server` 的双向 import（唯一硬前置）→ 拆实例/运行空间（P1）→ 观测+存储（P2/P3，最大块、耦合最松）
   → 维护迁移/dev（P4/P5）→ CLI（P7）→ 前端三个 UI 包（P8–P10）→ **最后**才动 `server/app.ts`（4,439 行单文件，先切片再搬包）。

## 1. 现状盘点

### 1.1 体量（`apps/diy2`）

| 区 | 文件数 | 行数 | 说明 |
|---|---:|---:|---|
| `server/` | 65 | 19,499 | 平铺一层；含 HTTP/WS 服务、RPC 命令面、观测、维护、迁移、dev 混沌 |
| `src/workbench/` | 20 | 6,418 | 工作台页面（settings / ops / 迁移屏 / 悬浮助手…） |
| `src/cli/` | 14 | 2,642 | `diy2` 全局命令实现（web/stop/ops/traces/facts/sessions/usage/runs/services） |
| `src/` 其余（入口 / lib / shims / lab 页） | 7 | 1,153 | `main.tsx` 110、`stops.tsx` 460（lab 页）、`lib/*` 353、`dev-mock` 130 等 |
| `tests/` | 90 | 14,147 | 全部 `import '../../server/xxx'` 或 `../../src/xxx`，随模块走 |
| `bin/diy2` + 4 个 vite/tsconfig/vitest 配置 + `index.html` | — | ~300 | 启动器与配置 |

`package.json` 已挂着 **38 个 `@diy-agent/*` 工作区依赖** + 25 个第三方依赖 —— 「装配清单」该长这样，问题是业务代码也长在里面。

### 1.2 server 按域切（65 文件 → 5 组）

| 组 | 文件 | 行数 | 主要内容 |
|---|---:|---:|---|
| 观测 / 诊断 | 31 | 8,491 | trace/span/otlp/prom/health/inspect(1,102)/cost-analysis(743)/loop-lag/profile/raw-request/redact/retention/spool/content-store/export-guard/db-query-* /version/log/monitor-config/system-chunks |
| 实例 / 服务面 | 20 | 3,303 | config(590)/index(440)/registry(374)/listen/probe/static/rpc/page-bridge(364)/page-tools/tool-output-read/repo-files/git-repo/cwd/bot-identities/agent-bridge/loop-modes/next-request/runtime-env/agent-hosted/open-dir |
| 维护 / 迁移 | 9 | 2,345 | maintenance(594)/maintenance-worker/migrate-mode(737)/migrate-worker/migrate-bot/resume/restart-after/services |
| dev 混沌 | 5 | 921 | dev(363)/dev-chaos/context-chaos/sample-chats/sample-gate |
| 核心领域（装配 + RPC） | 1 | 4,439 | `app.ts` 单文件：纯函数~430 行 + 路由段 488 行 + `createDiy2App` 2,273 行（其中 handlers 对象 2,923–4,318 约 1,400 行，实现 `diy2Api` 的 108 个方法） |

### 1.3 耦合点（拆包必须先处理）

- **双向 import**：`src/cli/` 13 处 `import '../../server/…'`（config / registry / probe / inspect / otlp / spool / health / services / restart-after / agent-hosted），
  同时 `server/index.ts` 反向 `import '../src/cli/options'`。CLI 与服务端现在是「一个包的两半」，**不先解这层，拆谁都会跨包成环**。
- **app.ts 是汇点**：39 个 server 文件被它直接 import；它本身没有别的调用方（除了 `dev.ts` 与测试）—— 搬包时它排在最后。
- **tsconfig / 测试 / 构建全靠「同包相对路径」**：`tests/` 90 个文件按相对路径引 server/src；拆包后测试要跟着模块搬进各包 `tests/`。
- **已有的 lib 化先例**：`entity-chat`（UI 20,504 行 113 文件 + 测试 8,705 行）、`workbench-shell`（2,047 行，依赖白名单只认 react/lucide/shadcn）、`chat-core`、`a2ui` 等。
  `docs/ui-architecture.md` §2 早就写了「apps/<app>/ 只装配不写业务 UI」—— 本次就是把这条规定落到 diy2 上。

## 2. 目标形态：壳子里留什么

`apps/diy2` 目标 = **启动器 + 配置**，代码只剩：

| 留下 | 行数 | 角色 |
|---|---:|---|
| `package.json` | — | 装配清单（dependencies = 它要装的 lib 列表） |
| `bin/diy2` | 54 | 全局命令入口（找 `build/prod/cli/index.mjs` 交 argv） |
| `server/index.ts` | 440 → 目标 ≤150 | 生产入口：读 argv → 装配 lib → 监听（worker 分流保留） |
| `src/main.tsx` | 110 → 目标 ~20 | 一行挂载工作台（`mountWorkbench()` 进 lib） |
| `vite.config.ts` / `vite.server.config.ts` / `vite.cli.config.ts` | ~250 | 构建配置（4 个 worker 入口留着） |
| `index.html` / `tsconfig.json` / `vitest.config.ts` / `sha.sh` | — | 配置与工具链 |
| `src/stops.tsx` / `blank.tsx`（可选） | 505 | lab 页，可留壳或移到独立的 lab 包 |

验收判据（拆完自查）：

- `apps/diy2/server/` 只有 `index.ts`；`apps/diy2/src/` 只有 `main.tsx`（+ lab 页）。
- 壳子里不出现领域名词（`registry` / `trace` / `maintenance` / `ModelConfigView`…）。
- 删掉任意一个 lib 包，壳子报「缺装配件」而不是「内脏被切掉」。

## 3. 拆包方案（10 个 lib，含包名与搬什么）

新建一级目录 **`pkgs.ts/app/`**（app 专属服务端库；与 `core/` `agent/` `ui/` 同级），包名统一 `@diy-agent/diy2-*`。
UI 侧放 `pkgs.ts/ui/`。

### 服务端（`pkgs.ts/app/`）

| 包 | 搬什么（源：`apps/diy2/server/`） | 行数 | 依赖方向 |
|---|---|---:|---|
| **P1 `@diy-agent/diy2-runtime`** | 实例 + 服务面 19 文件（**不含** `index.ts`，它留壳）：`config`(590) `registry`(374) `listen` `probe` `runtime-env` `open-dir` `cwd` `git-repo` `repo-files` `static` `rpc`(197) `page-bridge`(364) `page-tools` `tool-output-read` `bot-identities` `agent-bridge` `agent-hosted` `loop-modes` `next-request` | 2,863 | → core/*、agent/* |
| **P2 `@diy-agent/diy2-observability`** | 观测 20 文件：`trace`(505) `trace-disk` `traces-read` `traces-content` `span-ring` `otlp`(380) `prom-metrics` `metrics-registry` `health`(411) `inspect`(1,102) `cost-analysis`(743) `loop-lag` `profile-watch` `raw-request-log` `redact` `boot-history` `version` `log` `monitor-config` `system-chunks` | 6,286 | → P1、core/log |
| **P3 `@diy-agent/diy2-storage`** | 内容与查询 10 文件：`spool`(478) `content-store`(535) `content-policy` `retention`(315) `export-guard` `db-holder` `db-read` `db-query-runner` `db-query-worker` `db-query-env` | 2,205 | → sqlite、P1 |
| **P4 `@diy-agent/diy2-maintenance`** | 维护 / 迁移 / 恢复 9 文件：`maintenance`(594) `maintenance-worker` `maintenance-stats` `migrate-mode`(737) `migrate-worker` `migrate-bot` `resume` `restart-after` `services`(16) | 2,345 | → P1/P3、agent/entity-runtime |
| **P5 `@diy-agent/diy2-dev`** | dev 混沌 5 文件：`dev`(363) `dev-chaos` `context-chaos` `sample-chats` `sample-gate` | ~0.9k | → P1–P4 |
| **P6 `@diy-agent/diy2-core`** | `app.ts` 4,439 行：**先在包内按域切文件**（房间装配 / 消息与发送 / 提及-引用-技能解析 / 模型与角色 / 事件广播 / RPC handlers / 路由），再整包搬进来；`index.ts` 只留编排 | 4.4k | → P1–P5、agent/*、ui/*（协议） |

### CLI

| 包 | 搬什么 | 行数 |
|---|---|---:|
| **P7 `@diy-agent/diy2-cli`** | `src/cli/` 14 文件全搬（`web` 328 / `traces` 750 / `facts` 251 / `ops` 234 / `instance` / `options` / `index` / `services` / `sessions` / `usage` / `runs` / `detach-log` / `stop` / `prod-guard`）；`bin/diy2` 留壳 | 2.6k |

### Web UI（`pkgs.ts/ui/`）

| 包 | 搬什么（源：`apps/diy2/src/workbench/`） | 行数 |
|---|---|---:|
| **P8 `@diy-agent/diy2-settings-ui`** | 设置类：`ModelConfigView`(1,454) `LoopModesView`(263) `CompactConfigView`(153) `DefaultModelCard`(121) `ThemePicker`(139) `settings.ts`(87) | ~2.2k |
| **P9 `@diy-agent/diy2-ops-ui`** | 运维类：`MigrationScreen`(993) `MaintenanceView`(413) `ServicesView`(386) `RecoveryNotice`(341) `UsageView`(274) `status.ts` `usage.ts` | ~2.5k |
| **P10 `@diy-agent/diy2-workbench-ui`** | 工作台装配：`App.tsx`(463) `pages.tsx`(622) `global.tsx`(146) `FloatingAssistant`(396) `PageAssistant`(53) `ConversationAreaBar`(31) `chat-copy.ts`(11) + 把 `main.tsx` 的 Root/闸门逻辑收成 `mountWorkbench()` | ~1.8k |

### 不在本次范围

- `@diy-agent/entity-chat` 20,504 行 113 文件（最大 UI 包，但已是独立 lib）—— 若要再拆是**二期**单独议题，不在「入口包瘦身」里。
- 本地残留的空目录 `pkgs.ts/ui/{chat-page,workbench,workbench-ui,model-config,bot-config,workbench-plugin,kit,design,testing}` 只有 dist/node_modules（git 里没有）—— 顺带清理，与本方案无关。

## 4. 迁移路线（每步可单独验收、可回滚）

| 步 | 做什么 | 验收 |
|---|---|---|
| **S0** | 解双向 import：`src/cli/options.ts` 挪进 server 侧（与 `config.ts` 同处），`server/index.ts` 不再引 `../src/cli/options`；然后 `src/cli` 反过来只依赖 server 侧 | `./sha.sh check all` + diy2 单测全绿，行为不变 |
| **S1** | 建 `pkgs.ts/app/diy2-runtime`（P1）：纯搬运 + 改 import；对应测试搬进包 `tests/` | check + 单测；`./sha.sh lab` 起服务 smoke |
| **S2** | P2 observability + P3 storage（8.5k 行，最大块；边界最清晰） | 同上 |
| **S3** | P4 maintenance + P5 dev | 同上 |
| **S4** | P7 diy2-cli（2.6k）：`src/cli` 全搬，`bin/diy2` 留壳 | check + 单测 + `diy2 --help` / `diy2 web --restart` 冒烟 |
| **S5** | Web：P8 settings → P9 ops → P10 workbench（`main.tsx` 收到 ~20 行） | check + 单测 + lab 页手动验（ModelConfig/Maintenance/迁移屏） |
| **S6** | P6 diy2-core：**先**在 `apps/diy2/server/app.ts` 内按域切 6–8 个文件（行为不变、可分别单测），**再**整包搬到 lib；`server/index.ts` 只留编排 | check + 单测 + 全量手工回归（会话发送 / 账本 / 设置 / 迁移） |

**新增一个 lib 包要登记的清单**（逐项，别漏）：

1. `pkgs.ts/<组>/<包>/{package.json,tsconfig.json,src/,tests/}`（参考 `pkgs.ts/ui/chat-core`）
2. 根 `package.json` 的 workspaces `pkgs.ts/*/*` **自动覆盖**（不用改）
3. `tsconfig.all.json` 的 `references` 加一项
4. `pkgs.ts/vitest.alias.ts` 的 `LOCATIONS` 加一行（否则单测按 `dist` 解析 → 未构建包加载失败）
5. `apps/diy2/package.json` dependencies 改指向新包、去掉被搬走的内部相对 import
6. `scripts/build-order.mjs` 自动发现 + 拓扑排序（不用改）；`vite.server.config.ts` 仍内联工作区包（不用改）
7. 其它登记面：`scripts/publish-targets.mjs`（若包要发布）、`knip.json`（若管未用文件）

## 5. 风险 / 代价

- **最大的风险是「只换路径不换边界」**：拆 10 个包若依赖图还是 `P6 → P1..P5 → P1` 全连，收益只剩「文件分目录」。要求依赖**单向**：`core/utils → P1 runtime → P3 storage → P2 observability → P4 → P5 → P6 → 壳`，跨层只许向下。
- **app.ts 切片是唯一有行为风险的步**（4,439 行、108 个 RPC handler）：必须先切片跑一遍测试，再搬包；切片提交与搬包提交分开，出问题能二分。
- **测试归属**：90 个测试文件 14,147 行按模块搬进各包；跨包 fixture（如 `seed-*` / `models.test.ts`）要确认不形成测试级循环。
- **构建产物不变**：`vite.server.config.ts` 全内联成一个 `index.mjs`，拆包不改产物形状；但 build-order 会多编 6 个包，构建时间会涨（可接受）。
- **边界与 `@diy-agent/service` / `workbench-shell` / `chat-core` 已有能力有重叠**：P1 的 `services.ts`(16) 与 core/service、P10 的壳与 workbench-shell 是否该合并，S1 开工前逐个确认，别出现两份同职责实现。

## 6. 待裁（你来定点，我就按这个开工）

1. **范围**：一次全拆（server + cli + web，10 个包），还是先 server（P1–P7）后 web（P8–P10）分两批？
2. **落点**：新包放 `pkgs.ts/app/diy2-*`（新一级目录），还是并进 `core/` / `ui/`（按领域）？名字用 `diy2-*` 前缀吗？
3. **粒度**：10 个包（本稿）还是更粗（5–6 个：runtime / observability+storage / maintenance+dev / cli / web-ui / core）？
4. **第 6 步（app.ts 切片）**是否本轮就做，还是先做完 S1–S5 看效果再定？

## 7. 落地记录（2026-12-22，同一天按你的裁定执行）

裁定：**只拆 server（含 CLI）**；**更粗粒度（5 个包）**；**app.ts 本轮不动**；直接开工。

实际落的 5 个包（均在 `pkgs.ts/app/`，共 75 个源模块 + 1 个新增 info + 5 个 barrel = 77 文件、68 个测试文件迁入）：

| 包 | 内容 | 源文件 | 行数 | 测试 |
|---|---|---:|---:|---:|
| `@diy-agent/diy2-runtime` | 实例/配置/服务面/日志与外送 + `options.ts`（原 `src/cli/options`） + `info.ts`（`Diy2AppInfo` 从 app.ts 抽出，解 probe 对 app 的类型环） | 31 | ~3.1k | 23 |
| `@diy-agent/diy2-storage` | spool / content-store / db-* | 7 | ~2.2k | 5 |
| `@diy-agent/diy2-maintenance` | maintenance / migrate-* / resume / restart-after / dev 混沌 / sample | 11 | ~2.3k | 9 |
| `@diy-agent/diy2-observability` | trace* / span / otlp（配置在 runtime）/ prom / health / inspect / cost-analysis / loop-lag / boot-history | 15 | ~6.3k | 22 |
| `@diy-agent/diy2-cli` | 原 `src/cli` 13 个模块（`options` 进 runtime；入口仍叫 `src/index.ts`，**无 barrel**） | 13 | ~2.6k | 9 |

壳 `apps/diy2/server/` 只剩 **`app.ts`（4,439，本轮不动）+ `index.ts`（装配入口）+ `dev.ts`（dev 入口）**；`src/cli/` 目录已删；`tests/` 剩 22 个（依赖 app.ts / 前端 / 壳内部件的）。

登记面（都改了）：`tsconfig.all.json` references ×5、`pkgs.ts/vitest.alias.ts` LOCATIONS ×5、`apps/diy2/package.json` deps ×5、`node_modules` 软链（bun install + package-lock 同步）、`vite.server.config.ts`（version → runtime src、db-query-worker → storage src）、`vite.cli.config.ts`（CLI 入口 → diy2-cli src）、`knip.json`（去掉已搬走的 entry）、`apps/diy2/tsconfig.json`（显式 include runtime 的 version.ts，因为 vite 配置相对 import 它）。

护栏改动（拆包造成，已同步维护）：

- `check-error-code.mjs` 扫描面 `apps/diy2/server` → 加上 `pkgs.ts/app/diy2-*/src`；`LEGACY_THROW_BASELINE` 路径换新（20 + 20 处 / 14 文件，含新覆盖的 CLI）
- `check-barrel-closure.mjs` `DOMAIN_PACKAGES` 加进 5 个 diy2 服务端库（它们本就是 app 域侧库；别包的 barrel 仍不得拉它们），`docs/standards/build-and-deps.md` 同步
- `config.ts` 的 `findAppRoot` 认仓库布局（`diy.yaml` + `apps/diy2`）：CLI 搬出 `apps/diy2` 后源码态往上走不到 app 根
- 文档/知识库里的旧路径（`apps/diy2/server/*.ts`）批量改成新包路径

验证：`tsc -b tsconfig.all.json` ✓；`./sha.sh check all` ✓（仅 `check-migration-rehearsal` 因分支落后 main 一条迁移提交，rebase 后消失）；`./sha.sh build dev` ✓；6 个 workspace 的 vitest 全绿（apps/diy2 22 files/131 tests、runtime 23/219、storage 5/55、maintenance 9/72、observability 22/150、cli 9/45）。
