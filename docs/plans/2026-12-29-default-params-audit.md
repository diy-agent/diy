# 全仓默认参数盘点（默认参数治理 · 盘点稿）

> 状态：候选
> 出处：Work #260 u1（2026-12-29，worktree `260-default-params-audit`，base `main`）
> 范围：系统配置 / CLI 选项 / RPC 协议 schema / 内核参数 / 环境变量 / 路径与身份 / 其它「不传就默默兜底」的缺省。只做盘点，**不改业务代码**。

## 0. 结论先行

- **事故根因形状**：`resolveConfig` 的 `mode` 缺省 `production`，而 `resolveHome` 对 production 缺省 `~/.diy`。测试 / 脚本只传 `overrides` 或漏传 `home` 时，直接落到**生产数据根**，于是把生产 `model.yaml` 迁走了。缺省值不是「方便」，而是**把生产根设为默认目标**。
- **全仓默认参数不是一处，而是一张网**：启动配置（`config.ts` / `options.ts`）→ CLI 隐式缺省（`sessions` / `runs` / `usage` / `ops`）→ RPC `.optional()` 服务端兜底（`api.ts` 264 处 optional，handler 各自 `??`）→ 内核常量（`DEFAULT_*`）→ 环境变量兜底（库内直接读 `process.env`）。任意一层缺省错，都会静默用错数据根 / 身份 / 超时 / 写副作用。
- **最危险的不是「数值默认」，而是四类默认**：① **路径与数据根**（`~/.diy`、`prodHomeDir()`、`defaultHome()`）；② **写副作用 / 破坏性操作**（`dryRun=false`、自动迁移、自动清理、`backupBeforeMigrate` 缺省开）；③ **身份 / 权限 / 工具面**（`tools='shell'`、`approvalMode='auto'`、`DEFAULT_HUMAN`、`closed=true`）；④ **超时上限 / TTL**（bash 300s、run_code 30s、stall 5m/1m/30m、lease TTL 10m）。
- **建议总策略**：**凡是能写盘、能改状态、能连生产、能定身份、能定上限的参数，一律不得有默认，必须显式传**；纯内部调优 / 观测 / 展示 / 截断限额保留默认并集中到白名单纯常量；**禁止库内自己读 `process.env` 兜底**（env 由入口一处声明后显式注入）。
- **改造分批**：P0 先切数据根与写路径（config / CLI home 兜底 / 自动迁移 / 清理）→ P1 切身份与协议破坏性默认（`closed` / `approvalMode` / `tools` / 假人身份）→ P2 切超时上限与内核装配（stall / bash / run_code / lease TTL / keepTurns 冲突）→ P3 收拢 `DEFAULT_*` 常量与环境变量读进白名单。

---

## 1. 汇总

### 1.1 分类统计（入表条目）

| 类别 | 条目数 | 高危 | 中危 | 低危 | 主要位置 |
| --- | ---: | ---: | ---: | ---: | --- |
| 配置（启动与运行配置） | 22 | 5 | 11 | 6 | `pkgs.ts/app/diy-runtime/src/config.ts`、`options.ts`、入口 |
| CLI 选项 | 20 | 6 | 5 | 9 | `pkgs.ts/app/diy-cli/src/*.ts` |
| RPC / 协议 schema | 23 | 3 | 13 | 7 | `pkgs.ts/agent/protocol/src/api.ts`、`types.ts`、`flows.ts`、`apps/diy/server/app.ts` |
| 内核与运行时参数 | 87 | 10 | 39 | 38 | `pkgs.ts/agent/*`、`pkgs.ts/model/*`、`apps/diy/server/*` |
| 环境变量 | 23 | 2 | 11 | 9 | 各包 `process.env.*` 读取与缺省 |
| 路径与身份 | 16 | 3 | 5 | 7 | `config.ts`、`model/runtime`、`entity-runtime`、`dev-paths`、`run-registry` |
| 其它（观测 / 维护 / 展示 / 安装） | 14 | 0 | 2 | 12 | `diy-observability`、`diy-maintenance`、UI 常量、`diy.mjs` 等 |
| **合计** | **205** | **29** | **86** | **88** | — |

### 1.2 最危险 10 条（优先改造）

1. **`resolveHome` 生产缺省 `~/.diy`**（`config.ts:337-350`）——事故直接根因；生产入口不传 `--home` 就写生产根。
2. **`resolveConfig` `mode` 缺省 `production` + `serverOptions.mode` `.default('production')`**（`config.ts:450`、`options.ts:79`）——与上条组合：测试 / 脚本一漏参数就成生产。
3. **CLI 隐式生产根**：`sessions.ts:70` `home ?? join(homedir(), '.diy')`、`runs.ts:68` / `usage.ts:75` `home ?? prodHomeDir()`、`ops.ts:89` 读 `$HOME` 拼 `.diy`——破坏性 / 写库命令不传 `--home` 直接动生产库；`ops` 还绕过 `realHomeDir()`。
4. **破坏性命令 `dryRun` 默认 `false`**（`sessions.ts:51`、`runs.ts:50`）且 `maxAgeDays` 默认 7（`sessions.ts:48`）——不传参数就真删 / 真改库。
5. **`diy web` 启动前默认自动迁移旧数据根**（`web.ts:185` `autoSettleHomeMigration`）——自动杀旧实例 + 改名搬数据，home 算错就动生产。
6. **`workItems.close` 的 `closed` 默认 `true`**（`api.ts:683`）——RPC 不传参数即关闭 WorkItem（状态变更无默认更安全）。
7. **`tools` 缺省 `'shell'`**（`config.ts:514`）——不传参数默认给 bash 执行面（fail-open）。
8. **`DEFAULT_APPROVAL_MODE = 'auto'`**（`flows.ts:71`）——审批挡缺省自动，agent 自行推进 / 验收。
9. **压缩保留轮次两处默认打架**：`DEFAULT_BUDGET.keepTurns = 0`（`agent/src/compaction.ts:295`）vs `agent-runtime` 的 `keepTurns ?? 2`（`runtime.ts:186,234`、`compact.ts:24`）——同一动作（压缩）在两条装配路径保留量不同，且默认 0 = 全压。
10. **超时 / TTL 默认**：`WORKER_LEASE_TTL_MS = 10min`（`leases.ts:22`）、`DEFAULT_STALL` 5m/1m/30m（`stall-watchdog.ts:59`）、`DEFAULT_BASH_TIMEOUT_MS = 300s`（`chat-tools/src/index.ts:93`）、`DEFAULT_RUN_CODE_TIMEOUT_MS = 30s`（`run-code.ts:22`）——上限类默认应是显式配置面，不能藏在代码常量里。

---

## 2. 明细表

> 列义：`位置(file:line)` 均相对仓根；`危害` 按「误用后是否静默写错数据 / 改状态 / 连生产 / 丢权限 / 烧钱」分级：**高** = 静默动生产数据或不可逆写副作用或默认放权；**中** = 行为分叉 / 上限 / 清理 / 身份默认，误用有明显后果但可观察；**低** = 展示、截断、内部调优。`建议` 三选一：**必须显式** / **可留默认** / **删除**。

### 2.1 配置（启动与运行配置）

| 类别 | 位置(file:line) | 参数/常量 | 默认值 | 缺省时行为 | 谁消费 | 危害 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:450` | `resolveConfig(opts?.mode)` | `'production'` | 不传 mode → production；叠加 `resolveHome` 的生产缺省直接落到 `~/.diy`（事故链） | server/index.ts、dev.ts、diy-cli/web.ts、instance.ts、apps/diy/index.ts | 高 | 必须显式（mode 必传，禁止默认 production） |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:451` | `opts?.overrides` | `{}` | 不传 overrides → 全部参数走缺省 | resolveConfig | 高 | 必须显式 |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:452` | `moduleDir` | `process.cwd()` | 找 appRoot / repoRoot 的起点 | resolveConfig | 低 | 可留默认 |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:453` | `appRoot` fallback | `resolve(moduleDir)` | 找不到包根时把 moduleDir 当根 | resolveConfig | 低 | 可留默认 |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:465` | `launch` | `defaultLaunch(mode)`（prod / test / lab） | 手敲 `diy web --home run/diy/lab` 不自报 lab 而报 prod | 注册表 / 日志 / 数据根分层名 | 中 | 可留默认（非生产建议显式 `--launch`） |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:474-479` | `webDir` | `<buildRoot>/web`（存在则用） | 自动发现 UI 产物目录 | 静态服务 | 低 | 可留默认 |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:505` | `workDir` | `opts?.launchDir ?? process.cwd()` | 启动目录决定 bot 干活 cwd | bot 工作目录 | 中 | 必须显式 |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:508` | `retention` | `DEFAULT_CONTENT_RETENTION` 覆盖 `<home>/retention.json` | 无配置即按 30/30/24h 自动清历史内容（写副作用） | 维护任务 / 清理 | 高 | 必须显式（或改为 opt-in） |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:513` | `compact` | `DEFAULT_BUDGET` 覆盖 `<home>/compact.json`（keepTurns 0） | 无配置压缩保留 0 轮（全压） | TurnEngine / 压缩 | 中 | 必须显式（0 轮语义需明确告知） |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:514` | `tools` | `'shell'` | 不传 `--tools` 即给 bash 执行面 | 工具装配 | 高 | 必须显式 |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:517` | `maxSteps` | `undefined` → 内核 200 | 不传用 200 步上限 | TurnEngine | 中 | 可留默认（常量集中记录） |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:519` | `bashTimeoutMs` | `undefined` → 内核 300s | 不传用 bash 300s 上限 | bash 工具 | 中 | 可留默认（上限需显式可见） |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:521` | `dbMode` | production `isolated` / 其余 `inline` | 生产与测试 Store 路径分叉 | Store | 中 | 必须显式 |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:512` | `name` | `null` | 不传 `--name` 无名 | 多实例识别 | 低 | 可留默认 |
| 配置 | `pkgs.ts/app/diy-runtime/src/config.ts:233` | `defaultLaunch(mode)` | production→prod / test→test / 其余→lab | 入口名缺省推导 | 日志 / 注册表 | 中 | 可留默认 |
| 配置 | `pkgs.ts/app/diy-runtime/src/options.ts:79` | `serverOptions.mode` `.default('production')` | `'production'` | 服务端入口不传 `--mode` 即 production | 服务端入口 / `diy web` | 高 | 必须显式 |
| 配置 | `pkgs.ts/app/diy-runtime/src/options.ts:86` | `devOptions.mode` `.default('development')` | `'development'` | dev 入口不传即 development（安全方向） | dev 入口 | 低 | 可留默认 |
| 配置 | `pkgs.ts/app/diy-runtime/src/options.ts:33-67` | `configShape` 各字段 `.optional()` | 无 zod 默认 | 缺省下沉到 config.ts 各 resolver（分散兜底） | CLI / 入口 | 中 | 建议收紧为必传 |
| 配置 | `pkgs.ts/app/diy-runtime/src/options.ts:55-58` | `resume` | `'off'` | 不自动恢复未投递消息（2026-12-16 用户裁，安全方向） | 启动恢复 | 低 | 可留默认 |
| 配置 | `pkgs.ts/app/diy-runtime/src/options.ts:46-53` | `maxSteps` / `bashTimeoutMs` cliOption 说明 | 内核 200 / 300s | 不传走内核缺省 | CLI | 中 | 可留默认 |
| 配置 | `pkgs.ts/app/diy-cli/src/web.ts:212`、`instance.ts:144`、`pkgs.ts/app/diy/src/index.ts:144` | `resolveConfig({ mode: 'production' })` 硬编码 | production | CLI/桌面入口即使 `--home` 沙箱也按 production 裁决 | CLI web / instance / Electron | 中 | 必须显式（CLI 支持 `--mode`） |
| 配置 | `apps/diy/server/dev.ts:72-74` | `LAUNCH_DIR` env → `launchDir` | 未设 → `process.cwd()` | 启动目录从环境读取（唯一 env 输入） | dev 入口 | 中 | 可留默认（标注启动器专用） |

### 2.2 CLI 选项（`pkgs.ts/app/diy-cli`）

| 类别 | 位置(file:line) | 参数/常量 | 默认值 | 缺省时行为 | 谁消费 | 危害 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CLI | `pkgs.ts/app/diy-cli/src/sessions.ts:48` | `maxAgeDays` `.default(7)` | 7 天 | 不传按保留 7 天删 retired 行 | `diy sessions prune` | 中 | 必须显式（破坏性清理） |
| CLI | `pkgs.ts/app/diy-cli/src/sessions.ts:50` | `files` `.default(false)` | false | 不删 `sessions/*.jsonl` | `diy sessions prune` | 低 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/sessions.ts:51` | `dryRun` `.default(false)` | false（真删 + VACUUM） | 不传 `--dry-run` 即执行不可恢复删除 | `diy sessions prune` | 高 | 必须显式（或默认 true） |
| CLI | `pkgs.ts/app/diy-cli/src/sessions.ts:70` | `home` | `join(homedir(), '.diy')` | 不传 `--home` 直接操作生产库（删除不可恢复） | `diy sessions prune` | 高 | 必须显式 |
| CLI | `pkgs.ts/app/diy-cli/src/runs.ts:50` | `dryRun` `.default(false)` | false（真改库 + 搬文件） | 不传即执行 offload | `diy runs offload` | 高 | 必须显式 |
| CLI | `pkgs.ts/app/diy-cli/src/runs.ts:68` | `home` | `prodHomeDir()` | 不传 `--home` 直接改生产库 | `diy runs offload` | 高 | 必须显式 |
| CLI | `pkgs.ts/app/diy-cli/src/usage.ts:48` | `by` `.default('day')` | `'day'` | 只读分组缺省 | `diy usage summary` | 低 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/usage.ts:75` | `home` | `prodHomeDir()` | 不传读生产库（只读但易读错根） | `diy usage summary` | 中 | 必须显式（输出首行打印 home） |
| CLI | `pkgs.ts/app/diy-cli/src/ops.ts:89` | `homeOf()` | `join(process.env.HOME ?? USERPROFILE ?? '.', '.diy')` | 读 `$HOME` 拼 `.diy`，绕过 `realHomeDir()`；HOME 未设落 `./.diy` 相对路径；不认 `DIY_HOME` | `diy ops health` | 高 | 必须显式（统一走 `config.prodHomeDir` / `realHomeDir`） |
| CLI | `pkgs.ts/app/diy-cli/src/ops.ts:102` | `home` `.optional()`（desc 缺省 `~/.diy`） | `~/.diy` | 不传走 `homeOf()` | `diy ops health` | 中 | 必须显式 |
| CLI | `pkgs.ts/app/diy-cli/src/ops.ts:173` | `port` | `null` → 读 `<home>/app.port` | 不传自动发现实例端口 | `diy ops health` | 低 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/ops.ts:64` | `process.getuid?.()` | `0` | Windows 平台退化值 | `diy ops` | 低 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/index.ts:31` | `json` `.default(false)` | false | 文本输出 | 全局 CLI | 低 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/web.ts:61-62,76` | `detach` / `restart` / `open` `.optional()` | undefined（false） | 缺省前台、不重启、不自动开浏览器（安全方向） | `diy web` | 低 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/web.ts:49` | `READY_TIMEOUT_MS` | 15s | 等实例就绪超时 | `diy web` | 中 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/web.ts:55` | `READY_POLL_MS` | 120ms | 就绪轮询间隔 | `diy web` | 低 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/web.ts:185` | `autoSettle = deps?.autoSettle ?? autoSettleHomeMigration` | 自动迁移 | `diy web` 启动前默认杀旧实例 + 迁移 `~/.diy2` → `~/.diy`（写盘/改名/杀进程） | `diy web` 启动 | 高 | 必须显式（或交互确认） |
| CLI | `pkgs.ts/app/diy-cli/src/traces.ts:215` | `limit ?? 20` | 20 | trace 查询条数 | `diy traces` | 低 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/docs.ts:71` | `projectDir ?? process.cwd()` | cwd | 文档命令工作目录 | `diy docs` | 低 | 可留默认 |
| CLI | `pkgs.ts/app/diy-cli/src/instance.ts:167-172` | `deps?.moduleDir ?? import.meta.dirname`、`deps?.dir ?? registryDir()` 等 | 本机默认 | 无依赖注入时用源码目录 / 本机注册表 | `diy` instance 命令 | 中 | 可留默认（测试注入面） |

### 2.3 RPC / 协议 schema

| 类别 | 位置(file:line) | 参数/常量 | 默认值 | 缺省时行为 | 谁消费 | 危害 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:683` | `workItems.close.closed` `.default(true)` | `true` = 关闭 | 调用方不传即关闭 WorkItem（状态变更） | `workItems.close` | 高 | 必须显式（required，破坏性变更无默认） |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:1040` | `usage.summary.groupBy` `.default('day')` | `'day'` | 不传按天聚合 | `usage.summary` | 低 | 可留默认 |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:347` | `chat.history.limit` optional | 服务端 `HISTORY_LIMIT=400`（`apps/diy/server/app.ts:2596`）；0/负 = 全量 | 不传返回最近 400 条；0/负全量（可能巨大） | `chat.history` | 中 | 可留默认（建议把「全量」改显式开关） |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:369-374` | `chat.wait.timeoutMs` optional | 10s / 封顶 120s（`apps/diy/server/app.ts:695-701`） | 不传 10s | `chat.wait` | 中 | 可留默认 |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:369` | `chat.wait.sinceSeq` optional | 0 | 不传从第一条起 | `chat.wait` | 低 | 可留默认 |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:428` | `chat.list` limit optional | 20 / 封顶 100 | 不传 20 | 列表类 RPC | 低 | 可留默认 |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:1501,1515,1522,1530,1586,1711,1746,1780` | 查询类 `limit` optional | 20 / 50 / 10 / 200 等（handler 内 `??`） | 不传走各 handler 默认 | history / workItems / jobs 等 | 低 | 可留默认（统一常量化） |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:1916,1945,1970,2080` | `*wait.timeoutMs` optional | 10s / 30s / 120s（`apps/diy/server/app.ts:5055`、`app.ts:2665`、`app.ts:4646`） | 不传走各 handler 默认 | wait.* / delegation.wait | 中 | 可留默认 |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:2144` | `delegation.wait.timeoutMs` optional | 30s（`app.ts:4646`）；inbox 层 `undefined` = 无截止（`delegation/src/inbox.ts:99`） | 不传 30s | `delegation.wait` | 中 | 可留默认（无限等需显式） |
| RPC | `pkgs.ts/agent/protocol/src/api.ts:421` | `sessionHistory.includeRetired` optional | 缺省 true | 不传包含已折叠退休行 | `chat.sessionHistory` | 中 | 可留默认 |
| RPC | `pkgs.ts/agent/protocol/src/api.ts` | 264 处 `.optional()` 输入 | 散落 handler | 不传 = 由 server handler 猜 / 合并 / 全量 | RPC 全线 | 中 | 分批收紧（P1/P2 重点） |
| RPC | `apps/diy/server/app.ts:4393` | `dir ?? null` | `null` | 任务 / 项目不传 dir → 工作目录缺省落 cwd | tasks / projects 创建 | 中 | 必须显式（工作目录） |
| RPC | `apps/diy/server/app.ts:4410` | `requestId ?? spawn:uuid` | 随机 id | 不传生成新幂等键（重试会重复派活） | `tasks.spawn` | 中 | 必须显式（幂等键） |
| RPC | `apps/diy/server/app.ts:4744-4749` | `flowLoop.saveSettings` 各字段 `?? 当前值` | 沿用旧值 | 不传字段 = PATCH 合并 | `flowLoop.saveSettings` | 中 | 可留默认（明示 PATCH 语义） |
| RPC | `apps/diy/server/app.ts:5484` | `journal.list limit ?? 50` | 50 | 不传 50 | `journal.list` | 低 | 可留默认 |
| RPC | `apps/diy/server/app.ts:6259` | `jobs.tail lines ?? 40` | 40 | 不传 40 | `jobs.tail` | 低 | 可留默认 |
| RPC | `apps/diy/server/app.ts:5522` | `compact keepIn === null ? DEFAULT_BUDGET.keepTurns : …` | 0 | 手动压缩不传保留轮数 = 全压 | compact RPC | 高 | 必须显式 |
| RPC | `apps/diy/server/app.ts:6378` | `codeHost.timeoutMs: DEFAULT_RUN_CODE_TIMEOUT_MS` | 30s | 所有 run_code 默认 30s 上限 | `run_code` | 中 | 可留默认（上限可见） |
| RPC | `apps/diy/server/app.ts:1955` | `bashTimeoutMs: config.bashTimeoutMs ?? DEFAULT_BASH_TIMEOUT_MS` | 300s | 服务端装配 agent 时兜底 | agent runtime | 中 | 可留默认 |
| RPC | `pkgs.ts/agent/protocol/src/types.ts:1250` | `DEFAULT_CAPABILITIES` | nextStep true / approval false / multiAgent true / replay false | 不传能力位即得默认能力 | UI / 协议 | 中 | 可留默认（需与服务端一致） |
| RPC | `pkgs.ts/agent/protocol/src/flows.ts:69` | `DEFAULT_SPEC_ID` | `'default'` | 项目未选规范时用内置默认规范 | flows / work | 中 | 可留默认 |
| RPC | `pkgs.ts/agent/protocol/src/flows.ts:71` | `DEFAULT_APPROVAL_MODE` | `'auto'` | 无覆写 / 无全局设置 → 自动挡（agent 自行推进 / 验收） | `effectiveApprovalMode` / flow | 高 | 必须显式（默认改 human 或强制配置） |
| RPC | `pkgs.ts/agent/protocol/src/types.ts` | `TurnPricing.rates?` | `undefined` = 未定价 | 无价目显示未定价 | UI 计价 | 低 | 可留默认 |

### 2.4 内核与运行时参数

| 类别 | 位置(file:line) | 参数/常量 | 默认值 | 缺省时行为 | 谁消费 | 危害 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 内核 | `pkgs.ts/agent/agent/src/agent.ts:265` | `DEFAULT_MAX_STEPS` | 200 | 不传 maxSteps 即 200 步 | TurnEngine | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/agent.ts:314` | `DEFAULT_TOOLS_HINT` | 内置一句提示 | 无 toolsHint 注入默认提示 | system prompt | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/agent.ts:472` | `turnId ?? turn-<ts>` | 时间戳 id | 不传自动生成 | TurnEngine | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/agent.ts:480` | `maxOutputTokens ?? maxOutputTokensOf(modelKey)` | 目录值 / 16384 | 不传按模型目录或 DEFAULT_MAX_OUTPUT_TOKENS | LLM 请求 | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/agent.ts:542`、`pkgs.ts/agent/agent/src/stall-watchdog.ts:89-108` | `stallTimeouts ?? stallTimeoutsFromEnv()` | `DEFAULT_STALL` / env | 不传读 process.env（库内读 env） | Agent / SafeAgent | 高 | 必须显式（构造注入，库内禁读 env） |
| 内核 | `pkgs.ts/agent/agent/src/agent.ts:696` | `sessionId ?? turnId` | turnId | 无 sessionId 复用 | 观测 | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/agent.ts:784` | `maxRetries: 0` | 0 | 单步内不重试（外层 TurnEngine 重试） | agent / provider | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/retry-policy.ts:32` | `MAX_RETRIES` | 5 次 | 一轮最多重试 5 次 | TurnEngine | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/retry-policy.ts:35` | `BASE_BACKOFF_MS` | 2000ms | 首次退避 2s，翻倍 | TurnEngine | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/retry-policy.ts:49` | `MAX_BACKOFF_MS` | 32000ms（`2s * 2^4`；注释写 30s，实际 32s） | 单次退避封顶 | TurnEngine | 低 | 可留默认（修正注释） |
| 内核 | `pkgs.ts/agent/agent/src/stall-watchdog.ts:59-67` | `DEFAULT_STALL` | firstMs 300_000 / idleMs 60_000 / toolMs 1_800_000 | 首包 5m / 流静默 1m / 工具 30m | StallWatchdog | 高 | 必须显式（超时上限，启动时打印） |
| 内核 | `pkgs.ts/agent/agent/src/stall-watchdog.ts:74` | `DEFAULT_UNBOUNDED_TOOLS` | `['ask']` | 不设 env 即 `ask` 不受超时约束 | StallWatchdog | 中 | 可留默认（白名单） |
| 内核 | `pkgs.ts/agent/agent/src/stall-watchdog.ts:89-108` | `DIY_LLM_STALL_FIRST_MS / IDLE_MS / TOOL_MS`、`DIY_LLM_STALL_TOOL_UNBOUNDED` | 300s/60s/1800s / `['ask']`；0 = 关闭该段 | 环境变量可改停摆超时；非法值回落默认；空串 = 无豁免 | StallWatchdog | 中 | 可留默认（声明为运维 override，改注入） |
| 内核 | `pkgs.ts/agent/agent/src/progress.ts:50-51` | `WARN_RATIO` / `STALLED_RATIO` | 1/3、2/3 | 进度档位阈值 | UI 进度 | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/compaction.ts:295` | `DEFAULT_BUDGET` | `{ keepTurns: 0 }` | 压缩后 0 保留轮（全压） | TurnEngine / 压缩 | 高 | 必须显式 |
| 内核 | `pkgs.ts/agent/agent/src/turn-engine.ts:138` | `DEFAULT_COMPACT`（@deprecated） | `DEFAULT_BUDGET` | 旧导出兼容 | 兼容层 | 低 | 删除 |
| 内核 | `pkgs.ts/agent/agent/src/turn-engine.ts:1619` | `keepTurns ?? deps.budget?.keepTurns ?? DEFAULT_BUDGET.keepTurns` | 0 | 三级兜底到 0 | 压缩 | 高 | 必须显式 |
| 内核 | `pkgs.ts/agent/agent/src/turn-engine.ts:147` | `MAX_PREFIX_REBUILDS` | 2 | 前缀重建上限 | 缓存 / 重试 | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent-runtime/src/runtime.ts:186,234`、`compact.ts:24` | `keepTurns ?? 2` | 2 轮 | 旧 runtime 压缩路径保留 2 轮 —— 与 `DEFAULT_BUDGET.keepTurns=0` 冲突 | agent-runtime | 高 | 必须显式（统一口径，删除旧默认） |
| 内核 | `pkgs.ts/agent/agent-runtime/src/runtime.ts:61` | `agentId ?? 'default'` | `'default'` | 不传 agentId 走 default agent | agent-runtime | 中 | 必须显式（身份） |
| 内核 | `pkgs.ts/agent/agent-runtime/src/handler.ts:33` | `basePath ?? '/api/agent'` | `'/api/agent'` | 路由前缀缺省 | HTTP handler | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent-runtime/src/safe-agent.ts:68`、`pkgs.ts/agent/agent/src/safe-bot.ts:46` | `DEFAULT_HUMAN` / `DEFAULT_SAFE_HUMAN` | `{ id: 'human:me', name: '我', color: '#999', role: 'human' }` | 不传 human 即伪造「我」 | safe-agent / safe-bot | 中 | 必须显式（身份） |
| 内核 | `pkgs.ts/agent/compaction/src/compact-config.ts:48` | `DEFAULT_AUTO_COMPACT` | headtail + history limit summary model | 无配置自动压缩用该策略 | 自动压缩 | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/compaction/src/compaction.ts:64-70` | `DEFAULT_HEADTAIL` | triggerLines 100 / head 80 / tail 20 / maxLineChars 2000 / maxKeepBytes 102400 | 工具结果裁剪缺省 | 压缩 / 投递 | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/compaction/src/compaction.ts:119,130` | `DEFAULT_TOOL_RESULT_POLICY` / `DEFAULT_COMPACT_POLICY` | headtail 渲染 | 工具结果默认裁法 / UI 缺省策略 | 压缩 | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/compaction/src/compaction.ts:232` | `DEFAULT_REASONING_CLIP` | headChars 600 / tailChars 0 | 推理文本默认裁剪 | 投递 | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/compaction/src/compaction.ts:400` | `HARD_MAX_TOOL_RESULT_BYTES` | 100KB | 单条工具结果硬上限 | 投递 | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/compaction/src/compaction.ts:739` | plan `source: config / default` | 配置缺失回落 default 管道 | 静默走默认压缩管道 | 压缩 | 中 | 可留默认（UI 标明来源） |
| 内核 | `pkgs.ts/agent/compaction/src/history-limit.ts:44` | `DEFAULT_HISTORY_LIMIT` | `{ summary: { mode: 'model' } }` | 不配 limit 默认摘要模式 model | 历史压缩 | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/compaction/src/select-kept-boundary.ts:63-67` | `RETAIN_RATIO` / `TRIGGER_RESERVE_RATIO` / `TRIGGER_RESERVE_MIN` | 0.16 / 0.1 / 16_000 | 触发线 = 窗口 − max(10%,16k)；保留量 = 窗口×0.16 | 压缩边界 | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/llm-content.ts:40,48,50` | `DEFAULT_MAX_CHARS` / `DEFAULT_MAX_BYTES` / `DEFAULT_MAX_MESSAGES` | 4000 / 8192 / 60 | 观测正文外送上限 | OTel 外送 | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/llm-content.ts:104-120` | `contentCapturePlanOf` enabled | dev/test 默认 true，其余（含未设 `DIY_ENV`）false | 未设 `DIY_ENV` 当生产关外送 | tracing | 中 | 可留默认（安全方向） |
| 内核 | `pkgs.ts/agent/chat-tools/src/index.ts:93` | `DEFAULT_BASH_TIMEOUT_MS` | 300_000ms | bash 缺省 5 分钟 | bash 工具 | 高 | 必须显式 |
| 内核 | `pkgs.ts/agent/chat-tools/src/run-code.ts:22` | `DEFAULT_RUN_CODE_TIMEOUT_MS` | 30_000ms | run_code 缺省 30s | run_code | 高 | 必须显式 |
| 内核 | `pkgs.ts/agent/tools/src/shell/run.ts:183` | `timeoutMs === undefined ? limits.bashTimeoutMs` | limits 的 300s | 不传 timeout 用 limits | bash | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/code-runtime/src/types.ts:74-78` | `DEFAULT_LIMITS` | logBytes 65536 / logChars 4000 / valueChars 65536 | run_code 输出限 | run_code | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/tools/src/limits.ts:17,20,29` | `TOOL_OUTPUT_MAX_BYTES` / `MAX_LINES` / `MAX_LINE_CHARS` | 64KB / 2000 / 2000 | 工具输出截断 | tools | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/tools/src/file-write.ts:26,184` | `WRITE_MAX_BYTES` / `DIFF_MAX_BEFORE_BYTES` | 1MB / 2MB | 写文件 / diff 上限 | tools | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/tools/src/shell/result.ts:23` | `BASH_MAX_BUFFER_BYTES` | 32MB | bash 输出缓冲上限 | bash | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/tools/src/unified-diff.ts:20` | `DEFAULT_PATCH_CONTEXT` | 3 | diff 上下文行 | tools | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/output-budget.ts:21` | `MIN_OUTPUT_TOKENS` | 1024 | 输出预算下限 | LLM | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/agent/src/output-store.ts:42`、`projection.ts:56` | `TOOL_RESULT_OFFLOAD_CHARS` / `TOOL_STREAM_MAX_CHARS` | 120 / 64KB | 工具输出转存 / 流展示上限 | agent | 低 | 可留默认 |

| 内核 | `pkgs.ts/agent/attachment/src/store.ts:42,45` | `DEFAULT_MAX_BYTES` / `DEFAULT_HASH_LIMIT` | 64MB / 32MB | 附件大小上限 | attachment | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/work/src/leases.ts:22,114` | `WORKER_LEASE_TTL_MS` | 10 分钟 | 租约过期即懒判 expired（worker 丢写权） | workerLeases | 高 | 必须显式（TTL 无默认） |
| 内核 | `pkgs.ts/agent/work/src/leases.ts:113-116` | `now` / `newLeaseId` / `transaction` | Date.now / uuid / 直通 | 生产默认实现（测试注入面） | leases | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/work/src/leases.ts:173` | `parentBotId ?? ownerBotId` | Work owner | 不传父 bot 自动取 owner | workerLeases.acquire | 中 | 必须显式（身份） |
| 内核 | `pkgs.ts/agent/work/src/leases.ts:390-391` | `deliverable ?? 原值` / `receipt ?? 原值` | 保留旧值 | 不传字段不改 | workerLeases.write | 低 | 可留默认（PATCH 语义） |
| 内核 | `pkgs.ts/agent/jobs/src/run-registry.ts:361,370,379` | `KILL_GRACE_MS` / `MAX_RUNS` / `KEEP_DAYS` | 2s / 300 / 7 天 | 作业保留 7 天后清理 | jobs | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/jobs/src/job-tool.ts:21,191` | `WAIT_MAX_MS` / `timeoutMs` 缺省 | 600_000 / 30_000 | job wait 缺省等 30s，上限 10 分钟 | `job wait` | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/jobs/src/output-ring.ts:36,38`、`run-status.ts:84` | `LIVE_RING_BYTES` / `SETTLE_RING_BYTES` / `NOTIFY_TAIL_BYTES` | 256KB / 16KB / 4KB | 输出环与通知尾巴 | jobs | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/delegation/src/inbox.ts:50,98-99` | `POLL_MS` / `sinceSeq ?? 0` / `timeoutMs undefined` | 50ms / 0 / 无截止 | 不带 timeout 可无限等 | delegation inbox | 中 | 可留默认（无限等改显式） |
| 内核 | `pkgs.ts/agent/delegation/src/policy.ts:43`、`pkgs.ts/agent/subagent/src/service.ts:60` | `maxDepth ?? 1` | 1 | 委派 / 子代理默认最大深度 | delegation / subagent | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/delegation/src/service.ts:572` | `kind ?? 'review-request'` | `'review-request'` | 不传 kind 当 review-request 回执 | `delegation.report` | 中 | 必须显式（回执语义） |
| 内核 | `pkgs.ts/agent/subagent/src/service.ts:178,348-361`、`delivery.ts:55` | `state ?? 'running'` / `waitSettled` 无超时 / `historyLimit ?? 1000` | running / ∞ / 1000 | 子任务状态默认、等待可挂住 | subagent | 中 | 可留默认 |
| 内核 | `pkgs.ts/agent/flow-loop/src/rules.ts:102-110` | `DEFAULT_FLOW_LOOP_SETTINGS` | readonly true / autoAccept false / notify true / staleAfter 30min / scan 60s / cooldown 10min | 无配置自动扫描 60s、通知开 | flow-loop | 中 | 可留默认（缺省只读，安全方向） |
| 内核 | `pkgs.ts/agent/entity-runtime/src/bot-runtime.ts:3108-3110` | `stallRetryBackoffMs` / `maxRetries` / `maxSteps` | 2s / 5 / 200 | TurnEngine 装配写死缺省 | bot-runtime | 中 | 可留默认（常量集中） |
| 内核 | `pkgs.ts/agent/entity-runtime/src/db-tracing.ts:27` | `DEFAULT_SLOW_DB_MS` | 10ms | 慢查询阈值 | 观测 | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/entity-runtime/src/history.ts:1774-1775,2714-2717` | `DEFAULT_GET_CHARS` / `MAX_GET_CHARS` / timeline tokens / item chars / row limit | 4000 / 16000 / 30000 / 10000 / 3000 / 4000 | 历史检索预算 | history API | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/entity-runtime/src/context-compactions.ts:680-681,736` | `COMPACTION_LOOP_WINDOW_MS` / `THRESHOLD` / `RECALL_WITHIN_TURNS` | 10min / 2 / 3 | 压缩循环告警判据 | 诊断 | 低 | 可留默认 |
| 内核 | `pkgs.ts/agent/entity-runtime/src/a2ui-mode.ts:18` | `DIY_A2UI_MODE` | `off` | 环境开关默认关 | entity-runtime | 低 | 可留默认 |
| 内核 | `pkgs.ts/core/sqlite/src/index.ts:52-54,155-158` | `busyTimeout` / `wal` | 5000ms / true | openDb 缺省开 WAL、等锁 5s | 全库连接 | 中 | 可留默认（默认显式文档化） |
| 内核 | `pkgs.ts/core/sqlite/src/async.ts:64,143-144,158` | `timeoutMs` / `busyTimeout` / `wal` | 5000 / 5000 / 开 | 异步库缺省 | Store 子进程 | 中 | 可留默认 |
| 内核 | `pkgs.ts/core/sqlite/src/worker-entry.ts:47,54-56` | `dbPath ?? ''` / `busyTimeout` / `wal !== '0'` / `parentPid ?? ppid` | 空串 / 5s / 开 / ppid | 环境缺失时 dbPath 为空串 | store worker | 中 | 必须显式（dbPath 空串） |
| 内核 | `pkgs.ts/agent/entity-runtime/src/store-worker.ts:42,57,60` | `dbPath` / `slowMs` / `backupBeforeMigrate`（仅 `'0'` 关闭） | 空串 / 10 / 缺省开 | 缺省每次迁移前备份（写盘副作用） | store worker | 高 | 必须显式（备份开关） |
| 内核 | `pkgs.ts/app/diy-storage/src/db-query-worker.ts:26,72,78-79`、`db-query-runner.ts:34,85` | `DB_QUERY_TIMEOUT_MS` / `dbPath ?? ''` / timeout env | 2000ms / 空串 | db.query 缺省 2s 超时 | db.query | 中 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-storage/src/db-read.ts:19-23` | `DB_QUERY_DEFAULT_LIMIT` / `MAX_LIMIT` / `MAX_BYTES` | 200 / 1000 / 64KB | db.query 返回上限 | db.query | 低 | 可留默认 |
| 内核 | `apps/diy/server/wait-bus.ts:65,229-230,235-236` | `DEFAULT_CHANGE_CAPACITY` / `DEFAULT_OP_TTL_MS` / `DEFAULT_OP_LIMIT` | 4096 / 10min / 500 | 等待总线容量与操作 TTL | wait-bus | 中 | 可留默认 |
| 内核 | `apps/diy/server/mcp.ts:24,269` | `DEFAULT_MCP_TIMEOUT_MS` | 15_000ms | MCP 工具调用默认超时 | MCP 客户端 | 中 | 可留默认 |
| 内核 | `apps/diy/server/cache-state.ts:11-24` | `CACHE_TTL_FALLBACK_MS` / `CACHE_EXPIRING_RATIO` | 5min / 0.75 | 未知 provider 缓存 TTL 兜底 | 状态面板 | 低 | 可留默认 |
| 内核 | `apps/diy/server/app.ts:695-701,812` | `WAIT_DEFAULT_TIMEOUT_MS` / `MAX` / `QUIET_MS` | 10s / 120s / 200ms | chat.wait 缺省超时 / 静默 | wait RPC | 中 | 可留默认 |
| 内核 | `apps/diy/server/app.ts:537` | `DELEGATION_MAX_DEPTH` | 1 | 委派最大深度 | delegation | 中 | 可留默认 |
| 内核 | `apps/diy/server/app.ts:2216-2217,2230` | `DELIVERY_TEXT_KEEP_MS` / `DELIVERY_ROW_KEEP_MS` / `_RECOVERY_STALE_MS` | 7d / 30d / 2min | 投递行 30 天自动清理 | 清理 / 恢复 | 中 | 必须显式（纳入 retention 配置） |
| 内核 | `apps/diy/server/app.ts:367,369` | `_ASK_DRAFT_TTL` / `DIALOG_DRAFT_TTL` | 30min / 7d | 草稿自动清理 | 草稿 | 低 | 可留默认 |
| 内核 | `apps/diy/server/app.ts:2596` | `HISTORY_LIMIT` | 400 | chat.history 缺省返回 400 | chat.history | 中 | 可留默认 |
| 内核 | `apps/diy/server/app.ts:3498-3504` | `DIY2_DB_SLOW_MS` → `DEFAULT_SLOW_DB_MS` | 10ms | 慢 SQL 阈值 | 观测 | 低 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-maintenance/src/maintenance.ts:183-187` | `INITIAL_DELAY_MS` / `DEFER_MS` / `DEFER_LIMIT` / `BUSY_BUDGET_MS` / `KEEP_RUNS` | 60s / 15s / 3 / 20s / 20 | 维护任务延迟与保留 | maintenance | 中 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-runtime/src/retention.ts:32,141` | `DEBUG_LOG_KEEP_DAYS` / `DEFAULT_CONTENT_RETENTION` | 7d / 30d·30d·24h | 日志与内容保留 / 自动删除 | retention | 高 | 必须显式（或 opt-in） |
| 内核 | `pkgs.ts/app/diy-runtime/src/probe.ts:59-62` | `DEFAULT_SCAN_RANGE` / `SCAN_TIMEOUT_MS` / `SCAN_BUDGET_MS` / `SCAN_CONCURRENCY` | 5000-6000 / 350ms / 1500ms / 64 | 实例端口扫描缺省 | probe | 低 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-runtime/src/page-bridge.ts:32,35,38` | `PAGE_COMMAND_TIMEOUT_MS` / `TAB_STALE_MS` / `MAX_IN_FLIGHT` | 12s / 25s / 32 | 页面桥超时 / 并发 | page-bridge | 低 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-runtime/src/stop-pid.ts:12-13` | `STOP_TIMEOUT_MS` / `STOP_POLL_MS` | 3s / 100ms | 停进程宽限 | stop-pid | 低 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-observability/src/trace.ts:47,53,69-80` | `DEFAULT_EXPORT_SAMPLE_RATE` / rotate（`DIY_TRACE_MAX_*`） | 0.1 / 10MB×5×14d | 外送采样 10%，本地轮转 | tracing | 中 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-observability/src/trace-disk.ts:24-28`、`span-ring.ts:22-24`、`traces-read.ts:34` | trace 盘 / 环 / 读取上限 | 500·2·32MB / 500·4KB / 5000 | 观测存储上限 | observability | 低 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-observability/src/loop-lag.ts:70,72`、`boot-history.ts:19-26`、`health.ts:25-26` | 健康 / 启动风暴 / 滞后阈值 | 60s·0.05 / 200·10min·3·6 / 1s·5s | 健康判定阈值 | health | 低 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-storage/src/content-store.ts:36-40,124-145` | `DEFAULT_CONTENT_MAX_BYTES` / `MIN_DAYS` / `BLOB_KEEP_DAYS`（env `DIY_CONTENT_MAX_BYTES`） | 5GB / 1 / 7 | 超 5GB 自动淘汰内容（写/删副作用） | content-store | 中 | 可留默认（UI 可见） |
| 内核 | `pkgs.ts/core/log/src/file-exporter.ts:34-37`、`file-span-exporter.ts:23-25,37`、`sanitize.ts:18` | 日志轮转 / 截断 | 10MB·5·14d·4096 / 16KB / 2000 | 日志文件轮转与脱敏截断 | log | 低 | 可留默认 |
| 内核 | `pkgs.ts/core/migration/src/backup.ts:35,43` | `KEEP_BACKUPS` / `MIN_FREE_RESERVE_BYTES` | 3 / 5GB | 迁移备份保留与磁盘保留 | migration | 低 | 可留默认 |
| 内核 | `pkgs.ts/app/diy-runtime/src/log.ts:128` | `level` 兜底 | `'info'` | 非法 / 缺省级别回 info | log | 低 | 可留默认 |

### 2.5 环境变量

| 类别 | 位置(file:line) | 参数/常量 | 默认值 | 缺省时行为 | 谁消费 | 危害 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 环境变量 | `pkgs.ts/model/runtime/src/model-path.ts:23-28` | `DIY_MODEL_CONFIG` / `DIY_HOME` | 均未设 → `undefined` | 不读任何 model.yaml（不回落 `~/.diy`，正确方向） | model runtime | 中 | 可留默认（正面范例） |
| 环境变量 | `pkgs.ts/app/diy-runtime/src/runtime-env.ts:35-43` | `DIY_HOME ??=` / `DIY_MODEL_CONFIG =` / `DIY_ENV =` | 写入下游 | `DIY_HOME` 用 `??=`，其余强制覆盖 | 下游包 | 中 | 可留默认（机制本身） |
| 环境变量 | `pkgs.ts/agent/jobs/src/run-registry.ts:382-384` | `defaultHome()` = `DIY_HOME ?? ~/.diy` | `~/.diy` | 无 DIY_HOME 时作业数据写 `~/.diy/runs` | jobs registry | 高 | 必须显式（去掉 `~/.diy` 缺省） |
| 环境变量 | `pkgs.ts/core/dev-paths/src/index.ts:29-37`、`pkgs.ts/app/diy-runtime/src/registry.ts:65-79` | `DIY_DEV_HOME ?? ~/.diy/dev`、`DIY_INSTANCE_REGISTRY ?? <dev>/apps` | `~/.diy/dev` | 注册表 / 开发根缺省落 `~/.diy` | dev CLI / registry | 中 | 可留默认（设备级工具，注明） |
| 环境变量 | `pkgs.ts/agent/agent/src/stall-watchdog.ts:89-108` | `DIY_LLM_STALL_FIRST_MS` / `IDLE_MS` / `TOOL_MS` / `TOOL_UNBOUNDED` | 300s / 60s / 1800s / `['ask']` | 库内直接读 `process.env` 兜底 | StallWatchdog | 中 | 建议改为构造注入 |
| 环境变量 | `pkgs.ts/agent/agent/src/llm-content.ts:104-120` | `DIY_OTEL_CONTENT` / `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` / `DIY_OTEL_CONTENT_MAX_*` | 4000 / 8KB / 60；enabled 按 dev/test | 未设 `DIY_ENV` ≈ 生产 → 关外送 | tracing | 低 | 可留默认 |
| 环境变量 | `pkgs.ts/model/runtime/src/index.ts:126,292,434-446` | `DIY_LOCAL_MAX_OUTPUT_TOKENS` / `options.env ?? process.env` | 未设 → 16384 | 模型运行期读 env | model runtime | 中 | 可留默认（注入 env 优先） |
| 环境变量 | `pkgs.ts/agent/entity-runtime/src/a2ui-mode.ts:18` | `DIY_A2UI_MODE` | `off` | 环境开关默认关 | entity-runtime | 低 | 可留默认 |
| 环境变量 | `pkgs.ts/app/diy-storage/src/content-store.ts:126` | `DIY_CONTENT_MAX_BYTES` | 5GB | 内容体积上限 | content-store | 中 | 可留默认 |
| 环境变量 | `pkgs.ts/app/diy-observability/src/trace.ts:53,69-80` | `DIY_TRACE_MAX_BYTES` / `FILES` / `DAYS` / `OTEL_*` | 10MB / 5 / 14d | trace 轮转与 OTLP 出口 | tracing | 低 | 可留默认 |
| 环境变量 | `pkgs.ts/app/diy-runtime/src/log.ts:128-129`、`apps/diy/server/index.ts:141` | `DIY_LOG_LEVEL` | `'info'` | 非法值也回 info | log | 低 | 可留默认 |
| 环境变量 | `pkgs.ts/app/diy-observability/src/cost-analysis.ts:591-592` | `options.env ?? process.env` + `DIY_MODEL_CONFIG` | 覆盖 | 统计读 env 找模型目录 | cost | 低 | 可留默认 |
| 环境变量 | `pkgs.ts/core/sqlite/src/async.ts:143-144`、`worker-entry.ts:47-56` | `DIY_ASYNC_DB_BUSY_TIMEOUT` / `DIY_ASYNC_DB_WAL` | 5000 / WAL 开 | 进程环境传 db 参数 | sqlite | 中 | 可留默认 |
| 环境变量 | `pkgs.ts/agent/entity-runtime/src/store-worker.ts:42-60` | `ENV.dbPath` / `ENV.slowMs` / `backupBeforeMigrate` | 空串 / 10 / 缺省备份开 | 见 2.4 | store worker | 高 | 必须显式 |
| 环境变量 | `pkgs.ts/core/sqlite/src/async.ts:138`、`pkgs.ts/agent/entity-runtime/src/async-store.ts:166`、`pkgs.ts/app/diy-storage/src/db-query-runner.ts:62-67` | 整份复制 `process.env` 给子进程 | 全量继承 | 子进程拿到外层全部环境变量 | worker | 中 | 可留默认（注意隔离） |
| 环境变量 | `apps/diy/server/dev.ts:72-74` | `LAUNCH_DIR` | 未设 → `process.cwd()` | dev 入口 bot 工作目录 | dev | 中 | 可留默认（启动器专用） |
| 环境变量 | `pkgs.ts/model/models-dev-snapshot/src/index.ts:13-14` | `MODELS_DEV_URL ?? 'https://models.dev/api.json'` / `DEFAULT_INTERVAL_MS` | 官方 URL / 6h | 目录快照源与刷新周期 | model catalog | 中 | 必须显式（外部 URL 默认可疑）+ 周期可留 |
| 环境变量 | `pkgs.ts/core/os/src/os-instance.ts:40` | `DIY_OS_STRATEGY`（`osKindOf`） | 按 host platform | 平台策略覆盖 | os | 低 | 可留默认 |
| 环境变量 | `apps/diy/server/app.ts:3464,3498` | `DIY_CPU_PROFILE === '1'` / `DIY2_DB_SLOW_MS` | off / NaN→10 | 调试开关默认关 | server | 低 | 可留默认 |
| 环境变量 | `apps/agent-demo/server.ts:47-60,82,126` | `DIY_HOME`/`DIY_MODEL_CONFIG` 缺省回退 `run/diy/lab`（存在 model.yaml 时）；`DEMO_PORT 5300` / `DEMO_STORE memory` / `DEMO_STORE_DIR` / `DEMO_MODEL_STORE file` / `DEMO_WORKDIR` / `DEMO_SKILLS_DIR` | 同上 | demo 不设变量时借 lab 数据根 model.yaml | agent-demo | 中 | 必须显式（或限定 demo 专用） |
| 环境变量 | `pkgs.ts/app/diy-observability/src/trace.ts:200` | `OTEL_SERVICE_NAME` | `'diy'` | 服务名缺省 | tracing | 低 | 可留默认 |
| 环境变量 | `pkgs.ts/agent/agent/src/safe-bot.ts:104`、`pkgs.ts/agent/entity-runtime/src/workItems-remind.ts:71`、`pkgs.ts/model/catalog/src/catalog.ts:436`、`pkgs.ts/app/diy-runtime/src/otlp.ts:77`、`pkgs.ts/app/diy-runtime/src/version.ts:169-230` | `env ?? process.env` 透传 | `process.env` | 多处库内默认读进程环境 | 多处 | 低 | 可留默认（可逐步改注入） |

### 2.6 路径与身份

| 类别 | 位置(file:line) | 参数/常量 | 默认值 | 缺省时行为 | 谁消费 | 危害 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 路径与身份 | `pkgs.ts/app/diy-runtime/src/config.ts:223-225,337-350` | `resolveHome` 生产缺省 `prodHomeDir()` | `~/.diy` | production 且无 `--home` → 生产数据根（事故直接根因） | resolveConfig / 全入口 | 高 | 必须显式（删除生产缺省） |
| 路径与身份 | `pkgs.ts/app/diy-runtime/src/config.ts:244-252` | `isProdHome` 判据 | `.diy` / `.diy/diy` / `.diy2` / `.diy2/diy` | 非生产入口拿生产根会被拒（安全方向） | resolveHome | 低 | 可留默认（护栏） |
| 路径与身份 | `pkgs.ts/app/diy-runtime/src/config.ts:63,392-403` | `PROD_DEFAULT_PORT` / `resolvePort` | 生产 5192；非生产 0 / recorded（排除 5192） | 生产不传 `--port` 固定 5192；非生产内核分配或沿用记录 | 端口裁决 | 高 | 必须显式（生产端口无默认） |
| 路径与身份 | `pkgs.ts/app/diy-runtime/src/config.ts:488` | `modelConfigPath = join(home, 'model.yaml')` | 恒等于数据根 | 不再回落 `~/.diy/model.yaml` | model runtime | 低 | 可留默认（正面范例） |
| 路径与身份 | `pkgs.ts/app/diy-runtime/src/config.ts:66,309-326` | `BUILD_DIR_NAME 'prod'` / buildRoot | `<appRoot>/build/prod` | 产物路径推导 | 打包 / 入口 | 低 | 可留默认 |
| 路径与身份 | `pkgs.ts/model/runtime/src/index.ts:297-302,423-448` | `defaultModel` / `visionModel` | **无默认**（undefined = 不猜） | 房间空 key → 数据根 `defaultModel`；没有就抛错 | model runtime | 低 | 可留默认（正面范例） |
| 路径与身份 | `pkgs.ts/model/runtime/src/index.ts:108` | `DEFAULT_MAX_OUTPUT_TOKENS` | 16_384 | 模型目录无 maxOutputTokens 时兜底 | model runtime | 中 | 可留默认 |
| 路径与身份 | `pkgs.ts/model/provider/src/catalog.ts:10,16` | `DEFAULT_MODEL_ID` / `DEFAULT_MODELS` | `'deepseek-v4-flash'` / 3 条示例 | 仅 README / demo 展示数据 | provider README / demo | 低 | 可留默认（防产品路径引用） |
| 路径与身份 | `pkgs.ts/agent/entity-runtime/src/bot-defaults.ts:23,36-52` | `DEFAULT_COLOR` / `TRAITS` | `'#a1a1aa'` / 各 domainType 出厂值 | 不认识的类型走兜底 traits；建 bot 写进行内 | 建 bot | 中 | 可留默认（出厂值，落库后可改） |
| 路径与身份 | `pkgs.ts/agent/entity-runtime/src/docs-mounts.ts:29` | `DEFAULT_DOC_MOUNT` | `'docs'` | 未配置时默认挂项目 docs | 上下文挂载 | 中 | 可留默认 |
| 路径与身份 | `pkgs.ts/agent/entity-runtime/src/system-context.ts:441`、`bot-runtime.ts:642,2232` | `skillsRoot ?? join(homedir(), '.agents')` | `~/.agents` | 技能根缺省设备级 | skills | 中 | 可留默认（设备口径） |
| 路径与身份 | `pkgs.ts/agent/entity-runtime/src/docs-mounts.ts:61-62,102-103,115` | `~` / `~/` 展开 | `os.homedir()` | 配置里的 `~` 展开 | docs mounts | 低 | 可留默认 |
| 路径与身份 | `pkgs.ts/core/dev-paths/src/index.ts:28-43`、`pkgs.ts/app/diy-runtime/src/registry.ts:66-79` | `devRoot` / `registryDir` | `~/.diy/dev` / `<dev>/apps` | 注册表 / 开发根 | CLI / registry | 中 | 可留默认 |
| 路径与身份 | `pkgs.ts/agent/jobs/src/run-registry.ts:381-384,474` | `defaultHome()` / `rootDir ?? runRoot(defaultHome())` | `~/.diy` | 作业根缺省生产 | jobs | 高 | 必须显式 |
| 路径与身份 | `pkgs.ts/app/diy-runtime/src/config.ts:205-225` | `realHomeDir()` / `prodHomeDir()` | `userInfo().homedir` 优先，落 `homedir()` | 生产根判据不读 `$HOME`（正确方向） | 全路径判据 | 低 | 可留默认（正面范例） |

### 2.7 其它（观测 / 维护 / 展示 / 安装）

| 类别 | 位置(file:line) | 参数/常量 | 默认值 | 缺省时行为 | 谁消费 | 危害 | 建议 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 其它 | `pkgs.ts/app/diy/src/content-update-core.ts:13` | `DEFAULT_REGISTRIES` | `registry.npmmirror.com` + `registry.npmjs.org` | 不配源时去外部拉更新 | content update | 中 | 必须显式（外部源默认） |
| 其它 | `pkgs.ts/app/diy/src/content-update.ts:117-120,129` | tar 安全限额 / `ExtractLimits` | 20000 项 / 1KB / 256MB / 1GB | 更新包解压限额 | content update | 低 | 可留默认 |
| 其它 | `pkgs.ts/ui/entity-chat/src/address.ts:44`、`view.ts:20`、`workbench-shell/src/swipeParams.ts:38`、`cost-monitor/src/CostMonitorPanel.tsx:77` | UI 默认页 / 视图 / 手势参数 / 全局 chatId | `chat` / `chat` / `DEFAULT_SWIPE_PARAMS` / `page-assistant` | 纯展示默认 | UI | 低 | 可留默认 |
| 其它 | `pkgs.ts/ui/agent-ui-shadcn/src/message-list.tsx:20`、`agent-timeline.ts:33`、`entity-chat/src/components/ChaosDock.tsx:46`、`TraceLedger.tsx:1873` | 空态文案 / 可见性 / 布局 / 列宽 | 文案 / `scope: public` / `DEFAULT_LAYOUT` / `DEFAULT_COLUMN_WIDTHS` | 纯展示默认 | UI | 低 | 可留默认 |
| 其它 | `apps/diy/src/root-error-boundary.tsx:41`、`lib/migrate-gate.ts:15`、`lib/dom-incidents.ts:26` | 前端重试 / 探针超时 / 提示 TTL | 5s / 5s / 30min | UI 容错与提示 | 前端 | 低 | 可留默认 |
| 其它 | `pkgs.ts/core/template/src/render.ts:82` | `DEFAULT_MAX_DEPTH` | 8 | 模板递归深度上限 | template | 低 | 可留默认 |
| 其它 | `pkgs.ts/core/facts/src/expose.ts:22,35,47` | `DEFAULT_EXPOSE` / `DEFAULT_FULL_BUDGET` | `'index'` / 4000 | facts 已退役（仅参考） | facts | 低 | 随退役清理 |
| 其它 | `pkgs.ts/app/diy/src/index.ts:271` | `serverEnvOf(process.env)` | 继承所在进程 env | Electron 拉 server 时透传环境 | Electron | 中 | 可留默认（注意隔离） |
| 其它 | `pkgs.ts/app/diy/bin/diy.mjs:146-147,189` | `ELECTRON_MIRROR` / `DIY_ELECTRON_ZIP` / `DIY_CLI` | 未设不写 | 安装 / 拉起环境变量 | 安装器 | 低 | 可留默认 |
| 其它 | `pkgs.ts/app/diy-runtime/src/registry.ts:164` | `PARENT_DEPTH` | 4 | 父进程链追溯深度 | registry | 低 | 可留默认 |
| 其它 | `apps/diy/server/index.ts:48` | `process.exitCode ?? 0` | 0 | 启动失败时退出码 | server | 低 | 可留默认 |
| 其它 | `pkgs.ts/model/runtime/src/go-usage.ts:69,161` | `DEFAULT_TTL_MS` | 60_000ms | 套餐用量缓存 TTL | go-usage | 低 | 可留默认 |
| 其它 | `pkgs.ts/model/models-dev-snapshot/src/index.ts:14` | `DEFAULT_INTERVAL_MS` | 6h | 模型目录快照刷新周期 | catalog | 低 | 可留默认 |
| 其它 | `pkgs.ts/app/diy-maintenance/src/migrate-bot.ts:78,88,104` | `stallTimeouts` 缺省透传 | 未设不写 | 迁移 bot 路径与主体一致 | maintenance | 低 | 可留默认 |

---

## 3. 建议策略草案（供 u2 定规范）

### 3.1 绝对不得有默认（必须显式传，缺则报错）

1. **数据根 / 存储路径 / 外部端点 URL**：`--home`、`modelConfigPath`、`devRoot/registryDir`、`SOL` 类非本地 URL、DB 文件路径（`dbPath` 不得空串）。
2. **运行环境与实例身份**：`mode`（production / development / test 必传）、`launch`（非生产必给）、`name`（多实例）、`source`（消息来源）、`human` 身份、`parentBotId`、`agentId`。
3. **写副作用 / 破坏性开关**：`dryRun`、`autoSettleHomeMigration`、`backupBeforeMigrate`、`retention`、清理周期、`approvalMode`、`closed`（workItems.close）。
4. **工具面与权限**：`tools`（shell / files）、`unboundedTools`、任何能执行代码的默认。
5. **超时 / TTL 上限**：stall 三段、bash timeout、run_code timeout、lease TTL、MCP timeout、wait timeout——这些必须有配置面且可观察，不能只藏在代码常量里。
6. **模型选择**：`defaultModel` / `visionModel` 已经正确地「不猜」（无默认），应保持并推及所有模型字段。

**建议落地形式**：改为必传参数（TS `required`，zod 不 `.optional()` / 不 `.default()`）；返回值在 `describeConfig` / 启动行打印生效值，缺就报错并给出可执行提示（参考 `resolveHome` 的 `config/home-required` 错误码）。

### 3.2 可白名单保留默认（但集中、单一来源、可观察）

- **纯内部常量 / 调优**：截断字节 / 行数、日志轮转、观测容量、`progress` 阈值、`retry` 次数与退避、压缩裁剪参数（`DEFAULT_HEADTAIL`、`DEFAULT_REASONING_CLIP`）、后台扫描间隔。
- **纯展示 / UI 默认**：空态文案、默认视图、列宽、布局、默认页。
- **只读查询 `limit` / 分页默认**：`limit 20/50/200`、`lines 40`、`timeout 10s/30s`——但必须在 schema `.describe()` 里写清，且集中到常量。
- **运维 override 环境变量**（`DIY_LOG_LEVEL`、`DIY_TRACE_*`、`DIY_LLM_STALL_*` 等）：保留，但只能由入口一处读取并**显式注入**下游，不允许库内自己 `process.env` 兜底。

### 3.3 建议删除的缺省

- `DEFAULT_COMPACT` deprecated 导出（`turn-engine.ts:138`）。
- `agent-runtime` 的 `keepTurns ?? 2`（与内核 0 冲突）。
- `flows` 的 `DEFAULT_APPROVAL_MODE = 'auto'` 缺省（改为必须显式配置或默认 `human`）。
- `ops.ts:89` 自己拼 home 的逻辑（统一走 `realHomeDir` / `config`）。
- `apps/agent-demo` 回退 `run/diy/lab` 的 `DIY_HOME` 探测（demo 专用可保留但不得影响产品路径）。

---

## 4. 改造分批建议（先最危险）

| 批次 | 范围 | 内容 | 验收判据 |
| --- | --- | --- | --- |
| **P0（止血）** | 数据根 + 写路径 | ① `resolveHome` 删除生产缺省 `~/.diy`（`--home` 必传）；② `resolveConfig` `mode` 必传，`serverOptions.mode` 去掉 `.default('production')`；③ CLI `sessions` / `runs` / `usage` / `ops` 删除 home 缺省（改必传或只读输出打印 home）；④ `dryRun` 默认改 `true` 或改为显式 `--apply`；⑤ `web.ts` 自动迁移改显式或被交互确认 | 测试 / 脚本不传 home 时拒绝启动而非写 `~/.diy`；`sessions prune` / `runs offload` 无 `--apply` 不写盘 |
| **P1（身份 / 协议）** | RPC schema + 身份 | ① `workItems.close.closed` 改必传；② `DEFAULT_APPROVAL_MODE` 改 `human` / 必配；③ `tools` 必传（或默认 `files`）；④ `DEFAULT_HUMAN` / `DEFAULT_SAFE_HUMAN` 必传；⑤ `parentBotId` / `agentId` / `task dir` / `requestId` 必传 | `api.ts` 新增字段不得缺省；create / close / spawn 调用方显式传 |
| **P2（超时上限 / 内核）** | 内核装配 | ① 统一 `keepTurns` 口径（删除 `?? 2`，默认 0 改为显式配置）；② stall / bash / run_code / lease TTL / MCP timeout 提到配置面并启动打印；③ `stallTimeouts` 禁库内读 env，改构造注入；④ `backupBeforeMigrate` 显式 | 启动行打出全部上限；修改超时需显式配置；无环境变量隐式行为 |
| **P3（清理与白名单）** | 常量 / 清理 | ① 收拢 `DEFAULT_*` 到一处声明（按包 `defaults.ts`）；② 清理 `DEFAULT_COMPACT` / 死神默认；③ 环境变量读取集中到入口；④ 清理 / 展示默认加注释与 UI 可见 | 新写代码审查：默认只能来自白名单；`check` 增加静态检查（u2 机器护栏） |

**依赖与风险**：
- P0 改 CLI 必传参数会破旧脚本：建议短暂兼容期内在 stdout 打印实际 home（只读命令），写命令直接失败；
- P1 改 `closed` / `approvalMode` 为必传需同步改 UI 调用方（同仓内搜调用点）；
- P2 改超时默认值会影响长任务 / 长文本模型：变更前先在 lab 验证并打启动日志。

---

## 5. 盘点边界与验证

- **仅新增本文档，不改业务代码**；不碰生产数据根 `~/.diy`；所有验证用临时目录 / worktree 沙箱。
- **扫描方式**：`rg` 扫 `pkgs.ts/` 与 `apps/`（排除 `dist` / `node_modules` / 测试）的 `DEFAULT_*` 常量、zod `.default()` / `.optional()`、`process.env.*`、`??` 兜底、超时 / TTL / 租约 / 重试常量，再逐文件核对源码。
- **未纳入明细（低优先）**：纯 UI 样式 / 布局细节（已合并到 2.7 一行）、`scripts/*.sh` 外壳默认（不在本任务范围）、归档 `pkgs/` Python 包。
- **后续（u2/u3）**：u2 据本文档定去默认规范 + 机器护栏（建议检查点：禁止 `home` / `mode` / `dryRun` 默认；禁止库内读 `process.env`；`DEFAULT_*` 白名单）；u3 按 P0→P1→P2→P3 分批落地。

