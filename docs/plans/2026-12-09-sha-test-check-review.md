# sha.sh 的 test / check：现状地图与优化点（2026-12-09）

> 状态：草稿。原因是 ##75「改 gh 工作流为 linux cicd」的顺带 review。
> 数据全部来自本机 macOS（8 核 / 16G）实测 + Linux CI run 48335656327，不是估算。
> **本文只列判据与代价，不改任何脚本**；要动哪条另行开单位。
>
> **与 PR #817 的关系**：那份 PR（另一条会话在做，`230-test-green` 分支）已修掉本轮的
> T2（测试读到生产 model.yaml）与 T2b（happy-dom 未声明），修法比本文原稿更彻底；
> 本文保留其结论只作记录。但它让单包变慢 1.5~2x，因此 **T1（跨包并行）成了新的第一优先**。

## 一、`./sha.sh check` 现状地图

### 入口与分组

| 命令 | 跑什么 | 实测（热态） |
|---|---|---|
| `check all` | tsc 全图 + oxlint + rpc 浏览器 config + 15 条护栏（后 2 条慢） | 4.4s（本机热态，见下） |
| `check all --changed` | 按 `scripts/changed-plan.mjs` 裁面；`full`/`none` 直接退全量 | 与 all 同量级 |
| `check fast` | 同上但跳过迁移闸门 e2e + check-specs | ~3s |
| `check std` | `check-standards.mjs --run`（规范总表逐条） | ~2s |

### 单步代价（本机逐条计时，`sha.sh:496~500` 与 guards 数组）

| 步骤 | 耗时 | 备注 |
|---|---|---|
| `tsc -b tsconfig.all.json --noEmit` | 1.14s | 增量，靠 `.tsbuildinfo` |
| `oxlint pkgs.ts/ apps/` | 1.07s | 1105 文件 / 8 线程 |
| `tsc --noEmit -p rpc/tsconfig.browser.json` | 1.43s | **非 composite，每次全量** |
| `check-migration-gate.mjs --force` | 7.78s | 起 3 次真服务；有指纹缓存，命中 ~0.1s |
| `check-specs.mts`（tsx） | 1.17s | 家目录缺 SPECS.md 时 skip |

`_check_guards`（`sha.sh:466`）已把这些护栏并行跑：先各自重定向到临时文件，再顺序 `wait`。
所以 check all 的墙钟 ≈ tsc + oxlint + browser-tsc 串行三段（3.6s）+ 最慢的那条护栏。

### 优化点

**C1. 三段 node/tsc 串行，可并行成一个 wave。行号 `sha.sh:496~500`。**
`tsc -b`（1.14s）、`oxlint`（1.07s）、`tsc -p browser`（1.43s）互不依赖（lint 只读源码，
两套 tsc 各自的 config / buildinfo 也不同）。**实测**：串行 `real 4.35s` → 三段并行
`real 1.99s`，**收益 2.4s**（含 npx 解析开销；单独计时相加是 3.6s，因为每段都各付一次启动）。
代价：`run` 的输出前缀会交错（护栏那边已经接受了交错，可直接复用 `_check_guards` 的实现）。
注意 `browser` config 每次全量，1.43s 里有大半是 tsc 启动；并行后它成为新的关键路径。

**C2. `ensure_sync` 在每个入口各跑一次 —— 实测代价很小，不值得动。行号 `sha.sh:243` + `sha.common.sh:243`。**
`check.all` → `_check_full` → `ensure_sync`；`check.fast`/`check.std` 各自再调一次。
CI 里 `sync-deps` → `build-pkgs` → `build prod` → `check all` 四步各过一次。
**实测 `node scripts/check-sync.mjs --quiet` = 0.12~0.13s（三次）**，四步累计 ~0.5s。
原稿估「0.3~0.9s × 4 = 1~2s」是错的 —— 那是它 `--fix` / 全量路径的量级，快检路径只要 0.12s。
**结论：不做**（加缓存标记的复杂度换 0.5s 不划算）。

**C3. `check fast` 名为「快速」但省不了多少。行号 `sha.sh:366`。**
它跳的两条（迁移闸门 7.78s / check-specs 1.17s）在本机热态都**已经被缓存/skip 掉了**，
所以 fast 与 all 实测只差 0.0~0.2s。**判据没减但名字在开玩笑** —— 要么让 fast 真的省
（比如跳 `browser` tsc 这类 1.4s 的），要么承认它就是 all 的别名并说明。
**这是文档与语义问题，不是性能问题。**

**C4. `check fast` / `check std` 不做迁移闸门，但也没有任何输出提示「本次没验产物态」。行号 `sha.sh:366`、`575~580`。**
本轮之前 CI 就是这样：**跳过是静默的**，日志里只有一条 `·` 行（在 guards 循环里）。
本次已修 `check-migration-gate.mjs` 自身「跳过 vs 通过」的混淆（见下 §四），
但 `check fast` 那一档仍然是「安静地少验一件事」。建议在 `check fast` 结尾打一行
`⚠ 本次未验：产物态迁移闸门 / 规范总表（要全验用 check all）`。

**C5. `_check_guards` 的临时文件在成功时不清理失败信息，但也不打印通过项。行号 `sha.sh:466~485`。**
现状：成功 = 完全静默（只有 tsc/oxlint 的输出）。好处是安静，坏处是**「跑了 15 条」这件事
在日志里不可见** —— 本轮我在 CI 上就因此反复确认「闸门到底跑了没」。建议成功时打一行
`✓ 15 条护栏通过（含迁移闸门 e2e）`，或列出每条名字。**收益：可观测性，不是速度。**

**C6. `check-migration-gate.mjs` 的指纹缓存键包含 `build/prod` 的 mtime。行号 `check-migration-gate.mjs:60~66`。**
`treeFingerprint` 用 `(路径, size, mtimeMs)`。CI 上每次 `build prod` 出来的 mtime 都是新的 ⇒
**CI 永远不命中缓存**（这没关系，CI 本来就该每次跑）。但本机 `./sha.sh build` 之后也必失效，
即使产物内容一字未变。**这是正确的保守行为，不建议改**（改成内容哈希要多读 ~14MB）。
只记一笔：别指望本地 `check all` 能靠这个缓存省 7.8s，除非不重建产物。

**C7. `npx` 前缀每处都多付一次解析。行号 `sha.sh:496`、`499`、`500`。**
`npx tsc` / `npx oxlint` 在本地会走 `node_modules/.bin`，实测开销 <100ms，**收益太小，不建议动**。
列在这里是为了说明「为什么不是所有看起来能省的都该省」。

## 二、`./sha.sh test` 现状地图

### 入口与分组（`sha.sh:670~700`）

| 命令 | 跑什么 | 实测 |
|---|---|---|
| `test all` | 33 个 workspace 的 vitest，**串行** | **291s** |
| `test unit` | 同 all（`test.unit() { test.all "$@"; }`，`sha.sh:712`） | 291s |
| `test pkg <名>` | 名字子串匹配的 workspace | 单包 1~95s |
| `test related [文件]` | 导入链反查受影响测试（`scripts/related-tests.mjs`） | 视改动面 |
| `test e2e` | diy-app 意图测试（真 Electron，需自己装依赖） | 不常跑 |

### 耗时构成（`test all`，33 个 workspace）

| workspace | Duration | 占比 |
|---|---|---|
| `pkgs.ts/agent/entity-runtime` | 94.7s | **33%** |
| `apps/diy2` | 57.9s | **20%** |
| `pkgs.ts/ui/entity-chat` | 30.3s | 10% |
| `pkgs.ts/agent/bot` | 12.9s | 4% |
| `pkgs.ts/core/facts` | 9.9s | 3% |
| 其余 28 个合计 | ~46s | 16% |
| **vitest 自报合计** | **252s** | |
| 进程/sha 引擎开销 + 串行等待 | ~38s | 13% |
| **整条墙钟** | **~291s** | |

### 优化点

**T1. 33 个 workspace 完全串行 —— 但「并行」是两个层次，别搞混。行号 `sha.sh:640~660`。**

本机 8 核实测（2026-12-09）：

1. **包内并发**（一个 vitest 进程里多文件同时跑）—— **不稳**：同一份代码连跑两次
   `entity-runtime`，一次 986 全绿、一次红 1 条。PR #817 的记录更直接：「偶发 20-26 用例失败」。
   根 `vitest.config.ts:30` 早写了 `maxWorkers:1 / fileParallelism:false`，但
   `./sha.sh test` 是**逐包 `vitest run --root <ws>`**，绕过了根 config ⇒ 包内照样并发。
2. **跨包并行**（多个 vitest 进程同时跑不同 workspace）—— **稳**。实测：每包加
   `--maxWorkers=1 --no-file-parallelism` 后，3 个重包**同时**跑 → 全绿（986 / 389 / 124），
   墙钟 **120s**；它们串行（117s + 98s + 33s）= **248s** ⇒ **约 2x**。

结论：**包内必须串行、跨包应该并行**，两者不矛盾。

为什么现在更要紧：PR #817 把「调用处统一带 `--maxWorkers=1 --no-file-parallelism`」落地后，
**单包会变慢 1.5~2x**（实测 entity-runtime 95s→117s、diy2 58s→98s、bot 13s→33s）。
若不同时补上跨包并行，`test all` 会从现在的 ~290s **涨到 450~500s**。

做法：`_ws_vitest` 的逐包 for 循环换成令牌桶（默认 `min(4, nproc)`），**重包优先**开工
（长任务先跑，尾延迟最小）。代价：内存峰值（entity-runtime 单包要量）+ `--fail-fast` 语义要保住。

**T2. `test all` 继承调用者的 `DIY_HOME` / `DIY_MODEL_CONFIG` / `DIY_ENV` —— 在 bot 的 shell 里跑必红。行号 `sha.sh:649`。**

我的 shell 里带着 bot 进程的环境（`DIY_HOME=/Users/ccc/.diy2`、
`DIY_MODEL_CONFIG=/Users/ccc/.diy2/model.yaml`、`DIY_ENV=production`），`test all` 一路继承：
`pkgs.ts/agent/entity-runtime` 的 session 测试假设「测试机没有 model.yaml」，结果读到**生产**
model.yaml → `expected 'gh@commandcode/deepseek/deepseek-v4.1…' to be ''`；diy2 / bot /
entity-chat 同类。**实证**：`env -u DIY_HOME -u DIY_MODEL_CONFIG -u DIY_ENV ./sha.sh test all`
→ 这 4 个包全绿。

**⚠ 已被 PR #817 修掉**，且它的修法比本文原先的建议（`env -u` 绕开）更好：给测试一份
「没有 defaultModel」的临时数据根（`useModelHome`），把回退结果**钉成确定值**。`env -u`
只是把不确定性藏起来。**这条不需要再动。**

**T2b. `happy-dom` 被 7 个测试文件当运行环境用，却没有任何活跃 package.json 声明它。**
`// @vitest-environment happy-dom` 出现在 `pkgs.ts/ui/entity-chat/tests/*.tsx`（6 个）+
`pkgs.ts/ui/devtools-traffic`。根 devDependencies 只有 `@testing-library/*`，没有 `happy-dom`。
主仓 node_modules 那份是 2026-10-29 的历史残留（`docs/test-ownership.md:92` 还写着
「happy-dom 已有」）⇒ **干净 worktree / CI 跑 entity-chat 必红**（实测：`Cannot find package
'happy-dom'`，6 个文件的 fork worker 全起不来）。**也已被 PR #817 修**（补进根 devDependencies）。

**T3. `test all` 与 `test unit` 完全等价，两个名字一套实现。行号 `sha.sh:704~712`。**
`test.unit() { test.all "$@"; }`，帮助里写的「只跑单测」与「全仓」是同一件事。
要么删掉 `unit` 这个名字，要么让它真的只跑 `*.test.ts`（现在就是）。**语义债，不是性能问题。**

**T4. 有 `vitest.config.ts` 但没有 `tests/` 的包被静默跳过（3 个）。行号 `sha.sh:645`。**
`pkgs.ts/agent/compaction`、`pkgs.ts/agent/store-contract`、`pkgs.ts/core/rpc`。
注释说这是为了避免 vitest「一个测试都没找到就退 1」。**合理**，但建议在结尾汇总里
打一行 `· 跳过 N 个无测试的 workspace`，否则「跑过」和「跳过」在日志里长得一样。

**T5. 每个 workspace 起一次 vitest 进程，固定开销 1.3~1.5s。**
实测 `pkgs.ts/core/log`（1 条测试）墙钟 1.28s，其中 vitest 自报 Duration 0.8s。
33 个包 × ~1.2s ≈ 40s 是纯启动（与上面「~38s 开销」吻合）。**收益：合并成一个 vitest
process 跑全部 project 能省 30s+，但会打破 `maxWorkers:1` 的隔离假设**（根 `vitest.config.ts` 有
`maxWorkers:1 / fileParallelism:false`，理由是两个 Electron/http2 集成测试并发会偶发超时）。
**不建议动**：那行的注释明确说「并发跑偶发 20-26 用例失败」。T1 的并行要**按 workspace 粒度**、
且**把 root config 的 project 列表与 `_ws_vitest` 的关系理清**再动。

**T6. `test all` 不跑 `check`，两者完全独立。**
实际提交路径是「check all → 提交」，test 靠人记得跑。CI 里**只跑 check，不跑 test**
（本轮确认：workflow 只有 `check all`）。**这是缺口不是优化点**：要么把 `test all` 进 CI
（跨包并行后估 150~180s，可接受），要么明确「test 不进 CI」并在文档里写明理由。

**T7. 失败的可见性：`_ws_report` 只列包名。行号 `sha.sh:590~600`。**
`✗ 4 个 workspace 有失败` + 包名清单。真因在几百秒的滚动输出里，早被刷走了。
建议失败时把每个包的 `FAIL` 行摘出来重打一遍（约 10 行）。**收益：排障时间**。

## 三、CI 侧（`check.yml`）

**G1. 已完成**：runner 从 macOS 改 ubuntu（macOS hosted 排队 15 分钟拿不到机器）。
**G2. 已完成**：补 `./sha.sh build prod`，让产物态迁移闸门 e2e 在 CI 真跑（原先它一直 skip —— 这条判据在 CI 上从未生效过）。
**G3. 待定**：`test all` 是否进 CI（见 T6）。#817 落地后单包变慢，必须先补 T1 的跨包并行；
两者都做了估 **150~180s**，加现有 42s ≈ 3.5 分钟。不做 T1 直接进 CI = 8 分钟以上，不值。
**G4. 待定**：bun / node 缓存。当前 CI 42s 里 `bun install` 5s、checkout 2s，
不是大头，**先不做**。

## 四、本轮已修的两条（都在 CI 迁 Linux 时暴露）

**R1. `sha.sh:158` `gen-models` 取 mtime 用 `stat -f %m || stat -c %Y` —— GNU 上假兜底。**
GNU `stat -f` 的含义是「文件系统状态」，退 0 但不给时间戳 ⇒ `||` 分支永不触发 ⇒
`$(( ))` arithmetic syntax error，Linux CI 必红。改成 node 一行。

**R2. `check-migration-gate.mjs:180` 空窗轮询按「次数 600」封顶且 running 时不 sleep。**
一圈 = 一次 HTTP 往返，预算按机器速度烧。Linux 上 600 圈在迁移跑完前就烧完 ⇒
`sawSwitching` 恒 false（失败），同时 `stale === null` 变成**假通过**。
改成墙钟封顶 + running 期间 sleep(20ms) + 采不到样本时明确报「量不到 ≠ 通过」。

## 五、按代价÷收益排序（建议动手顺序）

| # | 项 | 收益 | 代价 | 风险 |
|---|---|---|---|---|
| — | ~~T2 / T2b~~ | **已由 PR #817 修**（更彻底的修法） | — | — |
| 1 | **T1** test 跨包并行（包内保持串行） | 3 重包 248s → 120s（~2x）；#817 后不补会从 290s 涨到 ~500s | ~30 行 | 中（内存/时序） |
| 2 | **C1** check 的三段 tsc/lint 并行 | 4.35s → 1.99s（实测） | ~15 行 | 低 |
| 3 | **T7** 失败包的真因重打一遍 | 排障 | ~10 行 | 无 |
| 4 | **C5** 护栏成功时打一行汇总 | 可观测性 | 3 行 | 无 |
| 5 | **C4/T4** 跳过也要说出来 | 防「静默少验」 | 各 1~3 行 | 无 |
| 6 | **C3/T3** `check fast` / `test unit` 的语义债 | 认知 | 文档 | 无 |
| — | T5 / C2 / C6 / C7 | 收益小（实测）或风险高 | — | **不做** |
