# 工具链：检查 / 测试 / 同步 / 发布 / Electron

> 二次披露文档：`AGENTS.md::tool.*` 只留一行触发条件，步骤与坑住这里。
> 所有入口都在 `sha.sh`（`./sha.sh --help` 看子命令）与 `sha.common.sh`（公共函数）。

## check — 提交前唯一检查

`./sha.sh check`（`all` 全量 / `std` 规范类 / `fast` 快速）串起：

1. `tsc -b tsconfig.all.json --noEmit`
2. oxlint
3. rpc 浏览器安全（`pkgs.ts/core/rpc` 不得引入 Node 能力）
4. 产物护栏（源码旁不得残留 `.js` / `.d.ts`，见 `AGENTS.md::rule.check`）
5. 可执行位护栏：shell 脚本索引 mode 必须 100755（`scripts/check-exec-bit.sh`）
6. 各领域规范索引护栏（`scripts/check-specs.mts`）：`~/SPECS.md` 的 key 唯一（G1）/ 指针可解析（G2）/ 链上**新增**未收录（G3，ratchet：存量基线 `scripts/specs-unindexed.txt`，`--update-baseline` 刷新）；总表缺失 = 跳过不算失败（##388）

改一个文件只跑受影响的测试文件；全量套件收工前跑一次（`~/AGENTS.md::dev.verify-budget`）。

## fmt

- 格式真源 = **各包 `.oxfmtrc.json`**（根 `.oxfmtrc.json` 兜底）。
- oxfmt **不读** `package.json` 里的 `oxfmt` 块，真实键名是 `tabWidth` / `printWidth` / `singleQuote`。
- 根 `fix()` 扫 `pkgs.ts/` **全量（含 .md / .json）**。
- **fmt 未纳入 `check`**（存量 ~400 文件待规范化，见 ##323(oxfmt 配置腐坏)）。

## test

- `./sha.sh test all` 全仓 · `unit` 只跑单测（`test-unit` 别名）· `pkg <名>` 指定 workspace · `related [文件]` 受影响切片（不带组只打印用法）。
- 旧 `apps/diy-app`（diy-app / diy-talk / diy-flow）已清理，相关 intent 测试不再跑；tests/ 下的 intent 用例以各包自行声明为准。

## sync — 新开 worktree 第一件事

`./sha.sh sync` = `bun install` + 各包 sync + electron 二进制收成共享软链 → 模型快照（`gen-models`，24h 内跳过）→ 真配置投影（`seed-run-home.sh`）。**顺序固定：先装依赖再干活** —— 后两步要 `node_modules` 里的东西（`npm run gen`、`seed-test-llm.mjs` 的 `js-yaml`），新 worktree 依赖没装时先跑投影会直接挂在 `Cannot find module 'js-yaml'`。幂等命中只跳 `bun install`，快照与投影仍每次过（幂等 / 24h 检查）。

- **装依赖走 bun**（2026-11-28 起，##44）：本机实测清空 `node_modules` 重装 4.5s（npm 45s）、幂等重跑 0.34s（npm 5.9s），且 bun 的 hoisted 布局与 npm 一致，`scripts/check-sync.mjs` 那套读 `package-lock.json` 的判据不用改。没装 bun 的机器回落 `npm i --workspaces --include-workspace-root`。
- 历史坑（npm 时代）：`--include-workspace-root` **不能省** —— 光 `npm i --workspaces` 只装 workspace、漏装根 `package.json` 依赖（`remark-gfm` 等），干净 worktree 上必现 build 解析失败。bun 按 workspaces 装且根依赖一起装，不存在这个问题。
- 两份 lock 并存：`bun.lock`（主用）+ `package-lock.json`（npm 兜底）；stamp 哈希把两份都算进去，改哪份都会触发重装。
- **真配置投影**：`./sha.sh sync` 把 `~/.diy` 的 `model.yaml` / `personas.yaml` / `providers.custom.yaml` / `data/models.dev.json` 投影进 `run/<app>/<label>/`（`scripts/seed-run-home.sh`；源缺省 `~/.diy`，`DIY_SYNC_HOME_SRC` 可覆盖，`DIY_SYNC_HOME=0` 关）。seed 只种示例数据。

## sync-gate — 入口自动过闸（`scripts/check-sync.mjs`）

build / check / test / lab 入口先跑只读快检：workspace 链接缺失或过期 + sync 印记 `node_modules/.diy-sync.stamp` 落后。（`vendor/sha` 2026-11-28 起是 git subtree，内容随 checkout 下来，不再有「submodule 未 init」这条判据；真缺了由 `sha.common.sh` 的入口硬门直接报。）命中即自动跑 `sync-deps`（只装依赖：`bun install` + workspace 链接 + 印记；`sync` 的 `gen-models` 与真配置投影**不跑**）。electron `dist` / `path.txt` 只提示不判定（由 `sync-deps` 的 `ensure-electron` 补；`npm i` 只补缺失、清不了改名残留，故 `sync-deps` 里另跑 `--fix` 精准清）。

`DIY_AUTO_SYNC=0` 关掉自动修（改为报错）；`./sha.sh sync-status` 只看状态。

## electron — 43 无 postinstall

- `require('electron')` 时二进制缺就在**当时进程里**下载、**无超时**：症状＝静默卡死数分钟、CPU 0%，日志看着像「在跑」。
- `dist` 是**悬空软链**（store 被缓存清理工具删）时更糟：自带 `install.js` 直接失败 `failed to create destination …: File exists`，并误导「删掉 node_modules/electron」，**不会自己重下**。
- 布局收口在 `scripts/ensure-electron.mjs`：全机一份 store + worktree 的 `dist` 只留软链 + 补 `path.txt`。
- 跑点：`sync-deps` 末尾自动跑且**不联网**；旧 `apps/diy-app` 的校验入口已随 diy1 清理。
- **缓存里明明有 zip 却重下**：`@electron/get` 缓存键 = 下载 URL 目录的 sha256；`~/.npmrc` 的 `electron_mirror` 只在 npm 上下文生效（运行时直接 node 没有 `npm_config_electron_mirror`）⇒ 走 GitHub 键必 miss。`ensure-electron` 显式读 npmrc 把镜像传下去，键才与 npm 安装时一致。
- **发行 CLI 不走惰性下载**（##478）：`diy` 用 `scripts/electron-bootstrap.mjs` 自己收口 —— 每个阶段先打印、镜像**并发探测**（各 3s 超时，逐个 ✓/✗ + 毫秒）、选**最快**的源、下载带百分比/速度/ETA、sha256 校验、解压心跳（静默 ≤ 2s）。`scripts/ensure-electron.mjs` 与它共用同一份探测/下载实现。
- 开关 / store 位置详见脚本头注。

## dist — 发布打包（根入口）

`./sha.sh dist [--app <name>] [--skip-gen] [-- <app dist 参数>]`

> 概念边界（2026-11-29）：**`build prod` = 生产完整产物（不打包）**，`dist` = gen + 生产构建 + 安装包。
> 只想让全局 `diy` 与用户安装同构、不需要安装包时，跑 `./sha.sh build prod` 即可。（旧命令名已退休：2026-12-24 起 @diy-agent/app-diy 不再声明 `bin`。）

一次性做完发布前打包，顺序固定：

1. **gen**：机器发现——所有 `sha.sh` 里声明了 `gen()` 的 workspace 都重算
   （当前：`pkgs.ts/model/catalog` 的假日表）。
   生成物有更新会提示一起提交；离线可用 `--skip-gen`。
2. **build-pkgs**：先编能力包 `dist/`（apps 的 build 读它）。
3. **app dist**：`apps/*` 里声明了 `dist()` 的跑 `sha.sh dist`；没有 `dist()` 但声明了 `build()` 的至少 build（diy = `build/prod/`）。`--app` 可只打一个；`--` 之后的参数原样透传。

它只打包、不上传；上传仍走 `./sha.sh publish` / `./sha.sh publish app <app>`。

## 数据根迁移（→ diy，2026-12-23；形状 2026-12-27 改成迁移页 + 整份改名备份）

- 生产数据根从 `~/.diy2` 搬回 `~/.diy`（diy1 / diy2 都是试验阶段名字，现在统一回 `diy`）。
- **桌面端（`diy app`）走迁移页，不弹框退出**：启动前 `planHomeMigration` 判出要迁（`ready` / `cleanup`）或 `conflict` 时开一页（`pkgs.ts/app/diy/src/migrate.ts` + `migrate-page-html.ts`），页面把步骤摆出来、用户点「开始迁移」：
  ① **停旧实例**（旧数据根 `~/.diy2` 上的活实例；整棵进程树，Windows 用 `taskkill /T /F`）；
  ② **备份旧数据**：`~/.diy` **整份改名** `~/.diy1.backup`（同盘 rename，**不拷贝**；是指向别处的软链也只改软链自己，指向的数据原地不动）；
  ③ **新应用入住**：`~/.diy2` 下全部条目（含 `migration/`）搬进 `~/.diy`，`diy2.db` 三件套改名 `diy.db`，旧家空壳目录删掉；
  ④ 页面提示完成 → 应用重启直接进主界面。
  启动早期（还没开窗）若判出要迁移，Chromium userData 临时放系统 temp（不占着 `~/.diy` 让 Windows 改名失败）。
- 判据（`@diy-agent/diy-runtime` 的 `home-migrate.ts`，只认库文件）：
  · `none`：旧家没库、新家没有旧残留；
  · `cleanup`：旧家没库，但新家有个不含 `diy.db` 的旧目录 → 改名 `~/.diy1.backup` 腾空；
  · `ready`：旧家有库（`diy2.db`/`diy.db`）、新家没有现行 `diy.db` → 可迁（新家旧内容一并改名备份）；
  · `conflict`：旧家有库、新家也有现行 `diy.db` → 不猜：迁移页给两个选择（用旧数据迁移＝先把现有 `~/.diy` 改名备份；用现有 `~/.diy`＝把 `~/.diy2` 改名 `~/.diy2.backup`）。
- **CLI**：`diy migrate-home [--dry-run]`（先停本机 diy 实例 = `stop --all` 口径再迁）；`diy web` 起之前 `autoMigrateHome`：`ready`/`cleanup` 自动迁，旧家还有活实例（legacy-live）不给 `--restart` 时报错，`--restart` 先停再迁；conflict 报错；agent 托管（`DIY_AGENT_HOSTED`）被拒（同 #119 守卫）。
- 2026-12-24 教训：legacy-live 时若照常拿 `~/.diy` 起，会在那儿建空库 + 撞 5192 + 把迁移挡成 conflict（那次「diy web --restart 无效」就是这么来的）。
- 库文件随迁移改名（`diy2.db` → `diy.db`）；已在 `~/.diy` 的旧库（升级上来还没迁过家）在下次起服务时由 `adoptLegacyDbFileName` 改名。
- `./scripts/migrate-home-to-diy.sh` 是迁移内建前的仓库脚本（历史参考；它还顺手 `./sha.sh build prod` + 起实例探活）。

## 全量改名完成（2026-12-27）

2026-12-24 只统一了对外命令名 `diy`，实现层内部仍留着旧名；**2026-12-27 已全部改成 `diy`**：

- 包名 / 目录：`apps/diy`、`pkgs.ts/app/diy-{cli,runtime,storage,maintenance,observability}`（`@diy-agent/app-diy`、`@diy-agent/diy-*`）
- `APP_ID = 'diy'`、RPC 前缀 `diy`（`diyApi` / `prefix: 'diy'`）、span 名 `diy.*`、metrics 前缀 `diy_*`、环境变量 `DIY_*`
- 库文件 `diy.db`（旧名 `diy2.db`；**起服务时 `adoptLegacyDbFileName` 自动改名**，三件套 db / -wal / -shm 一起改；改名前的只读 CLI 走 `dbPathOf` 回退旧名）
- **唯一保留的旧名**：迁移代码里识别历史数据的常量 —— 旧数据根 `~/.diy2`、旧库文件名 `diy2.db`、历史脚本 `scripts/migrate-diy2-home.sh`。
  这些是磁盘上真实存在的旧路径，不能改字；新代码不写它们。

## publish — npm（`@diy-agent` scope）

- 根 `./sha.sh publish [--dry-run]` → 清单 **`scripts/publish-targets.mjs`**（唯一来源；`release` 工具共用；别在文档里抄包名）（应用不在这个清单里，见下面 app publish）。
- **改版本 = release-please**（2026-12-28 起，见下面「release-please」节）：GitHub Actions 读 conventional commits 自动开 Release PR（改 `package.json` 版本 + `CHANGELOG.md`），合并 Release PR 即打 tag + 建 GitHub Release；不再手写 changeset。合并后本地跑一次 `./sha.sh release sync-lock` 把 lock 对齐；npm 发布仍走 `./sha.sh publish`。
- 辅助：`./sha.sh release status`（本地 vs registry）/ `./sha.sh release sync-lock`（把 package.json 版本同步进两个 lock + sync 印记）/ `release bump patch|minor|major [--only a,b] [--set 包=版本]`（**应急用**的手工改版本，日常用 release-please）——见 `scripts/release.mjs`。
- **dev 测试包（手动，按需给其他机器测）**：`./sha.sh release dev [--only a,b] [--all] [--stamp <UTC YYYYMMDDHHmm>] [--dry-run] [--skip-build]`
  · 只在需要别的机器测试时手动跑，**不随 merge main 自动发**；
  · 版本号 = **dev 构建身份** `<base 核心三段>-dev.<UTC stamp>.<git 短 sha>`（与 `version.ts` 同一串：build 用同一个 stamp 注入，npm 版本 == 运行时 `app_version`），`npm dist-tag = dev`（不占 `latest`），只改发行物、不动仓内 `package.json`；
  · 工作区脏拒发（`.dirty` 不能上 npm）；缺省发两个 app（`@diy-agent/app-diy`、`@diy-agent/diy`）+ 相对 `main` 改过的库包（忽略文档/测试）；
  · 其他机器：`npm i -g @diy-agent/diy@dev`（或 `@diy-agent/app-diy@dev`）；
  · 旧名 `release canary` / dist-tag `canary` 已退役（子命令留一个版本周期做别名；registry 上旧的 `canary` tag 不再更新，看到就 `npm dist-tag rm <pkg> canary` 清掉）。
- 能力包 publish = `tsc -p tsconfig.build.json` + `scripts/npm-publish.mjs`：在 `dist/` 生成发行版 `package.json`（`exports` 指 `*.js` + `.d.ts`）→ `npm publish dist`。**产物目录只有 `build/` 与 `dist/` 两种**（2026-11-15 起老包的 `lib/` 也迁完了；`.gitignore` 不再拦 `lib/`，落错地方会以未跟踪文件露出来）。
- app publish = `./sha.sh publish app <app>`（缺省 `diy`；实现 scripts/npm-publish-app.mjs）：把 `bin/` + `build/prod/` 组装到 `dist/` → `npm publish dist`（产物根固定 `build/prod`）。
  · 服务端 app（`apps/diy`）：`build/prod/{web,server,cli}`，`bin/` 是 node CLI。
  · Electron 薄壳（`pkgs.ts/app/diy`，包名 `@diy-agent/diy`）：`build/prod/{main/index.mjs, electron-bootstrap.mjs}`，
    `bin/diy.mjs` 是合并后的统一 `diy` 命令（`diy app` 起窗 / `diy web` 等转给 @diy-agent/app-diy CLI / `diy electron` 准备二进制）（`electron-bootstrap.mjs` 从 `scripts/` 拷进产物）再起窗口；
    运行依赖 = `@diy-agent/app-diy`（server/web/cli 产物）+ `electron`（被 vite 内联的 `diy-runtime` 在发行 manifest 去掉）。
## release-please（版本管理，2026-12-28 起；替代 changesets）

- **工具**：`googleapis/release-please` + `googleapis/release-please-action@v4`（GitHub Actions 跑，实现在 `.github/workflows/release-please.yml`）。
  读 conventional commits → 自动算每个包该升哪一级（`fix` → patch、`feat` → minor、`!` / `BREAKING CHANGE` → major）→ 维护一个 Release PR
  （改 `package.json` version + 各包 `CHANGELOG.md` + `node-workspace` 插件同步内部依赖版本）→ 合并 Release PR → 打 tag + 建 GitHub Release。
  **不再手写 changeset / 不再手工判断改了哪个包**。
- **双通道（分支）**：
  | 分支 | 配置 / manifest | 通道 | 版本形态 | npm dist-tag | GitHub Release |
  |---|---|---|---|---|---|
  | `main` | `release-please-config.json` / `.release-please-manifest.json` | 正式（prod） | `X.Y.Z` | `latest`（`./sha.sh publish`） | 正式 release（`latest`） |
  | `dev` | `release-please-config.dev.json` / `.release-please-manifest.dev.json` | dev 预发布 | `X.Y.Z-dev[.N]`（`prerelease` 策略，`prerelease-type: dev`） | `dev`（`./sha.sh publish --tag dev`） | prerelease（不占 `latest`） |
  流程：特性 PR 先进 `dev`（dev 通道发出来测）→ 测好后 `dev` 合并进 `main` → main 上 release-please 开正式 Release PR → 合并发正式版。
- **配置生成（别手改那 4 个 JSON）**：`node scripts/gen-release-please-config.mjs`（`--check` 校验一致）——
  从 `scripts/publish-targets.mjs`（发布清单）+ 各包 `package.json` 版本生成 4 个文件（45 个发布包）。
  · `component` = 包名去掉 `@scope/`（如 `@diy-agent/diy` → `diy`；tag = `<component>-v<版本>`，所以 `diy` 的 tag 是 `diy-v<版本>`，沿用桌面发布约定）；
  · 插件：`node-workspace`（内部依赖版本联动，`merge:false`）+ `linked-versions`（`diy` 与 `app-diy` 同版本线，group `diy-app`，替代原 changesets 的 `linked`）；
  · `pkgs.ts/app/diy` 在 main 配置里 `draft: true`（先建草稿 release，等 `release.yml` 上传 Windows 安装包后再转正——保住「latest 不指半成品」的闸门）；dev 配置里 `draft:false`；
  · `bootstrap-sha` = 0.4.1 的 version 提交（首次 Release PR 只统计这之后的提交；第一轮 release 后该值会被忽略，可删）。
- **桌面整包发布联动**：release-please 用 `GITHUB_TOKEN` 建的 tag 不会触发别的 workflow（防递归）→
  `release-please.yml` 在 `pkgs.ts/app/diy` 有 release 时用 `gh workflow run release.yml -f tag=diy-v<版本>` 拉起桌面发布
  （`release.yml` 支持 `workflow_dispatch`）。dev 通道 tag 带 `-dev` → 只建 GitHub prerelease 不上 R2、不占 latest。
- **Release PR 合并后要补的一步**：release-please 只改 `package.json` + `CHANGELOG.md`，**不动 lock** →
  本地跑 `./sha.sh release sync-lock` 把 `package-lock.json` / `bun.lock` 的 workspace 版本对齐 + 重写 sync 印记，提交到合入后的分支。
- **npm 发布仍走仓内脚本**（本地手跑）：`./sha.sh publish`（库）/ `./sha.sh publish app --app <app>`（app）；dev 通道版本加 `--tag dev`。
  发布成功后自动打仓内风格 git tag `<包名>@<版本>`（best-effort push）；已存在跳过；dev 测试包不打。
- **回退 dist-tag**（发布错了 / 要退回上一版）：
  `npm dist-tag ls <pkg>` 看当前指向；`npm dist-tag add <pkg>@<旧版本> latest` 把 latest 指回旧版本；
  （npm 不允许重发同版本：改版本号 + 发新 patch 是唯一修法，dist-tag 只是把「装的人该拿到哪个」掰回去）。
- **人工改版本号（应急）**：提交里写 `Release-As: x.y.z`（release-please 认）或 `./sha.sh release bump …`（应急改盘上版本，需自行补 changelog）。
- 旧 changesets 配置（`.changeset/`）已删；`@changesets/cli` devDependency 暂留未清（不在发版链路里）。
- 旧 `dev 构建身份`（`./sha.sh release dev`，`<base>-dev.<stamp>.<sha>`、`dev` dist-tag）保留不变 —— 它是给其他机器发的测试包，不占正式版本号、与 release-please 无关。

## 版本规则（SemVer 2.0.0 + npm dist-tag 业界约定）

三个「版本词」各管一段（2026-12-24 与 prod.review 对齐；canary 一词已退役）：

| 词 | 形态 | 谁生成 | 发布？ | 用途 |
|---|---|---|---|---|
| 正式版 | `X.Y.Z` | release-please Release PR（main）→ `./sha.sh publish` | `latest` + git tag `<pkg>@X.Y.Z` | 对外发布线 |
| dev 预发布 | `X.Y.Z-dev[.N]` | release-please Release PR（dev 分支，prerelease 策略） | `dev` dist-tag（`./sha.sh publish --tag dev`）+ GitHub prerelease | dev 通道 |
| dev 构建身份 | `<base 核心三段>-dev.<UTC yyyyMMddHHmm>.<7~40 位小写 hex sha>[.dirty]` | `pkgs.ts/app/diy-runtime/src/version.ts`（build 注入）；`./sha.sh release dev` 用它作发行版本号 | `dev` dist-tag（`npm i pkg@dev`），不改仓内 package.json | 运行时身份 `agent_turn_requests.app_version`、花费分析版本表、缓存告警收敛；给其他机器的测试包（测完即弃，不占版本号） |

- `dev` 的 `base` = `@diy-agent/app-diy` 的仓内版本（`apps/diy/package.json`，release-please 管）的核心三段 `X.Y.Z` —— **dev 构建版 = 仓内版本的 `-dev.<stamp>.<sha>`**，版本 bump 后自动跟随；仓内版本带预发布后缀（`X.Y.Z-dev`）时取核心三段 `X.Y.Z` 拼 dev 后缀（同 version.ts 的 base 规则）。
- `dev` 的 stamp **用 UTC**（semver 预发布号数字段要有稳定排序、跨时区可比）—— 这是全仓时间口径的**唯一例外**；日志 / 文档 / 时间戳仍守 `docs/standards/time.md` 的本地时区+偏移。
- 汇报里的叫法：`-dev.` 那串一律叫「**app 构建身份**」（例 `app 构建身份 0.0.4-dev.202612241644.7fde98b70`），不叫「版本」；「版本」专指 release-please 的发布数字。
- 发测试包（`./sha.sh release dev`）就是**把构建身份发到 npm**：同一个 stamp+commit 先定再传给 build → bundle 注入的 `__DIY_APP_VERSION__` == npm 版本号；工作区脏拒发（`.dirty` 不上 npm）；同 commit 重发会得新 stamp 新版本（npm 不许重发同版本），不靠自定义 id 区分。

  · 正式版 `MAJOR.MINOR.PATCH`（release-please Release PR / 应急 `release bump`）发 `latest`；
  · dev 预发布 `<下一正式版>-dev.<序号>`（dev 分支 release-please）发 **`dev`** dist-tag（`./sha.sh publish --tag dev`）；
    `./sha.sh publish app --app diy --version 0.0.3-next.0 --tag next`
    （`--version` 只改发行物 `dist/package.json`，不动仓内版本；序号只增不复用）；
  · `latest` 永远指稳定版：`npm i pkg` / `npm i -g pkg` 拿正式版，`npm i pkg@next` / `npx pkg@next` 才拿实验版；
    semver 里同核心正式版 > prerelease（`0.0.3 > 0.0.3-next.0`），依赖范围 `^0.0.3` 默认不匹配 prerelease；
  · 已知细节：**全新包第一次发布**时 registry 会自动把 `latest` 也指到首个版本（传 `--tag` 也如此，`npm dist-tag rm latest` 被拒）
    → 首个正式版发 `latest` 后自动归位；之后 `--tag next` 只动 `next`。首次发布 registry 异步处理（几分钟内只见占位 `0.0.0-stage`），别急着重发。
  · Electron 薄壳的 `electron` 依赖写精确版本（与 electron-builder `electronVersion` 对齐）：`^43.8.6` 会漂到未经 binary 校验的新 43.x，
    首次启动要额外下载 120MB。
- 仓内 `package.json` 恒指 `src/*.ts` 且留 `private:true`（护栏，别为了让 publish 通过而改）；发行物由脚本剥离。
- **仓内依赖改写**：仓内写 `*` / `workspace:*`，发布时统一改成 `^${仓内版本}`（唯一实现在 `scripts/npm-publish-common.mjs`）。不改写就会装回旧版 —— ##478 之前出过事：chat-page（当时还存在）依赖 `ui: ^0.1.0` 而 ui 已是 0.2.0，用户装到的是旧 ui。
- **可重复跑**：发布前 `npm view <name>@<version>` 探一下，已存在就跳过（npm 不允许重发同版本），部分失败后直接重跑整条即可。
- app 的 `bin/` 必须**入库**：##478 事故 = app-chat@0.1.0 是手工攒 `dist/` 发的，`bin/diy.mjs` 只存在于某台机器的磁盘上，仓库里没有 ⇒ 发布形态无从修。
- 认证 `NPM_PUBLISH_TOKEN`（环境变量或 `~/.bashrc`）；CI 无则跳过而非报错。registry 恒指 `registry.npmjs.org`（本机 `~/.npmrc` 的淘宝镜像会被临时 userconfig 覆盖）。

## GitHub Releases（桌面整包分发 + 自动更新，2026-12-26 批 11；2026-12-27 收窄 mac/win + R2 同步；2026-12-28 只发 Windows）

Electron 壳（`@diy-agent/diy`）的整包分发走 **GitHub Releases**（public 仓，`owner=diy-agent repo=diy`），客户端由
**electron-updater** 自更新。npm 全局安装仍是开发/CLI 分发形态，两者不冲突；**不要各自宣布一套版本**：
Release 版本 = `pkgs.ts/app/diy/package.json` 的 version（release-please 管），tag 统一 `diy-v<version>`。

- **配置**：`pkgs.ts/app/diy/electron-builder.yml`
  · `publish: { provider: github, owner: diy-agent, repo: diy, releaseType: release, tagNamePrefix: diy-v }`
  · **只发 Windows**（2026-12-28 定）：win 出 `nsis`（portable 不支持自更新，未签名也能自更新）。
    macOS 未签名（无 Developer ID + 公证）无法自更新，发了白搭 → release workflow 不再构建 mac（mac 的 electron-builder 配置留着供本机开发验包用）；
    图标 `res/{icon.icns,icon.ico,icon.png}`（由 `scripts/gen-diy-icons.mjs` 生成并入库，`--check` 核对最新）。
- **自动更新**（`pkgs.ts/app/diy/src/updater.ts` + `updater-core.ts`；纯逻辑单测在 `tests/updater-core.test.ts`）：
  · 只认打包形态（`app.isPackaged`）；启动 30s 后检查一次、之后每 24h；`autoDownload=false` —— 有新版本只提示，
    用户点「下载」→ `downloaded` → 点「更新并重启」→ 轮询 server 的 `GET /api/idle`
    （`running=0 && queued=0` 才算空闲；与 `wait.idle(global)` 同一份 `scopeActivityOf` 不另算）→
    `quitAndInstall()` → app-shell 的 before-quit 优雅停 server 子进程（SIGTERM→SIGKILL）→ 重启新版。
  · 页面侧经 preload（`src/preload.ts`，产物 `build/prod/main/preload.cjs`）的 `window.diyUpdater`
    调 `status/check/download/install/onStatus`（IPC 通道 `diy:updater:*`）；浏览器直开 `diy web` 时没有该对象，页面要先判存在。
- **发版链路（GitHub Releases → 对象存储（R2）→ 官网下载页；`.github/workflows/release.yml`；桶名 / 端点 / 域名见私有运维文档，不在本仓）**：
  1. 合并 main 的 release-please Release PR（`pkgs.ts/app/diy` 升到新版本；`@diy-agent/app-diy` 与它版本线 linked；release-please 打 tag `diy-v<ver>` + 建 draft release）；
  2. `release-please.yml` 用 `gh workflow run release.yml -f tag=diy-v<ver>` 拉起本 workflow（人工推 tag 仍可触发；tag 必须等于 package.json version，prepare 会校验）；
  3. workflow 四段全绿：`prepare`（校验 + 复用 release-please 建的 draft release，没有则 `gh release create --draft`）→ `build`（windows-latest：`sha.sh sync-deps` →
     `sha.sh build prod` → `pkgs.ts/app/diy/sha.sh dist --win --publish always`；整个 build ≈ 2 分钟）→ `publish`（草稿转正，此时 latest release 才指向新版）→
     `r2`（下载本版 win 资产 + `latest.yml` → 上传 R2 桶的 `releases/<tag>/` → `<下载域名>/releases/<tag>/`；
     仓 secret `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_ENDPOINT` / `R2_BUCKET`；二进制长缓存，`latest.yml` 短缓存 + `text/yaml`）。
  4. 更新官网下载页：`./sha.sh gen-download --from-release diy-v<ver>`（版本数据 JSON → 生成页面）→ PR 合并 main → 自动部署。
  · dev 通道（tag 带 `-dev`）：同一 workflow 只建 GitHub prerelease（`--prerelease --latest=false`），不上 R2、不更新官网；官网与 R2 只放正式版。
  5. 产物：`diy-<ver>-x64.exe` + `*.blockmap` + `latest.yml`（**没有 mac / linux 产物**；2026-12-28 起不再发 mac）。
- **验证判据**：
  · `gh release view diy-v<ver> --json isDraft,assets` —— `isDraft=false` 且资产齐（win exe、对应 blockmap、latest.yml）；
  · `curl -sI <下载域名>/releases/diy-v<ver>/latest.yml` → 200（或 `curl -L` 拿到 `version: <ver>`）；
  · 官网下载页版本号 / 链接已更新到 `<ver>`；
  · 已装客户端「检查更新」→ 下载 → 更新并重启 → 新版起来且正在跑的轮不被切断（win NSIS 不签名可自更新）。
  · 本机只验打包：`cd pkgs.ts/app/diy && ./sha.sh dist --mac --dir`（不 publish）。
- **回滚**：`gh release edit <tag> --draft=true` 或把 latest release 指回上一个（`gh release edit <上一 tag> --latest`）；
  客户端不做降级（electron-updater 只升不降），要退回得手动装旧包；R2 上旧对象按 `releases/<tag>/` 不可变路径保留。
- **限制**：**只支持 Windows**（2026-12-28 起不再发 macOS —— 未签名无法自更新；以后要发 mac 得先配 Developer ID + 公证）；
  **win 不签名即可自更新**；Windows 未签名会出 SmartScreen 提示；客户端自更新读 GitHub Releases 的 `latest.yml`
  （`publish: github`），R2 / 下载域名是官网下载页的源（也是后续可换的国内源）。
- **Cloudflare / R2 / DNS / Workers 运维**（凭据位置、`cf` / `wrangler` 命令、R2 补传、常见坑）：见本机私有运维文档（不在本仓）。

## 内容更新（壳 / 内容分层，2026-12-27）

首次安装包内嵌一份内容快照（`Resources/diy/build/prod`，兜底 + 离线可用）；之后**壳与内容分开更新**：

| 层 | 包 | 源 | 机制 |
|---|---|---|---|
| 壳（主进程 + preload + updater） | `@diy-agent/diy` | GitHub Releases | electron-updater 整包（低频） |
| 内容（server + web + cli） | `@diy-agent/app-diy` | npm registry | `content-updater.ts`（日常） |

- 落盘：`<home>/runtime/app-<ver>/` + 指针 `<home>/runtime/current.json`（按数据根分，lab 不串生产）；
  解析顺序 `resolveContent`：指针指向且完整的 runtime 版本 → 否则回退内嵌快照。
- 更新流（`pkgs.ts/app/diy/src/content-update*.ts`；纯逻辑 / 解包单测在 `tests/content-update*.test.ts`）：
  · **检查**：`resolveLatestContent` 并发探测 registry（缺省 `registry.npmmirror.com` → `registry.npmjs.org`，取最快；
    `DIY_UPDATE_REGISTRY` 逗号分隔显式覆盖），取 `dist-tags.latest`，比当前内容版本大才算有更新；
    元数据缺 `dist.integrity` 或 integrity 格式/算法不认识时，该 registry **判不可用**（fail closed）→ 换下一个 registry，全部不可用才报错；
  · **安装**：下 tarball（**必做 SRI 校验**：integrity 缺失 / 格式不认识 / 算法不是 `sha512` 或 `sha256`（`sha1` 已拒）一律拒绝，
    连暂存目录都不建）→ gunzip + 解析 ustar → 解到 `.staging-<ver>`（`build/prod/server` + `web` 必须存在）
    → 把壳内嵌的 `node_modules`（tinypool）拷进去 → rename 成 `app-<ver>` → 原子写 `current.json`；
  · **解包边界**（npm 包实际不该带特殊条目，但异常 / 恶意包不能静默或越界，以下一律**拒绝整包**）：
    symlink（type 2）/ hardlink（type 1）/ 其他特殊类型（char/block/fifo 等）；重复条目；截断 tar / 头校验和不符 / 非法头字段；
    超长路径（>1024 字节）；单文件 >256MB / 解压总量 >1GB / 条目数 >20000（防 tar bomb，gunzip 也带 `maxOutputLength`）。
    截断包含「数据未写完」与「最后一个条目的 512 字节 padding 被截掉」两种。
    pax：`x` 只处理 `path` / `size`（作用于紧随其后的一个条目，其他字段忽略）；`g`（global header）只校验语法并显式忽略，
    不会污染后续条目的 path / size；GNU 长名 `L` 受路径上限约束，`K`（longlink）拒绝。mode 只留 `0o777`（去掉 setuid/setgid/sticky），保留可执行位。
    路径穿越（`..` / 绝对路径）沿用跳过不写（不落到 `dest` 外）。
  · **生效**（`index.ts#applyContentUpdate`）：停自己起的 server → 用新目录起 server → 窗口 `loadURL` 刷新（不重启壳）；
    新内容起不来 → 把 `current.json` 指针拨回旧版本、换回旧内容并尝试重新起旧 server，错误文案（`contentUpdateFailureMessage`）
    说清「更新失败原因 + 回滚到哪个版本 + 旧内容是恢复了还是也起不来」，在设置→更新页展示；复用到的外部实例不杀（报错让人手动重启）。
    旧版本目录留 2 份，残留暂存目录也清掉。
  · 页面侧：`window.diyContentUpdater`（`status/check/install/onStatus`，IPC `diy:content-updater:*`）；打包态启动 30s 后自动查一次。
- **回滚与数据库迁移（策略，2026-12-27）**：
  · 内容回滚**只回 `current.json` 指针**（旧内容目录还在就切回去），**SQLite 迁移向前不可逆**：新内容启动时 `openStore` 跑过迁移，
    库已经被迁到更高版本，回滚指针不会把库退回去；
  · **回滚后库比代码新时怎么办**：服务端启动（`apps/diy/server/index.ts` / `dev.ts`）只读探 `migration_history`，
    发现**当前代码不认识的迁移记录**（`migration.unknown.length > 0`，= 库版本高于本代码）时**拒绝启动**（退出码 78），
    不再静默继续跑；同时把可读中文原因写入 `<home>/runtime/startup-error.json`（`diy-runtime` 的 `startup-error`），
    壳 `startServer` 失败后读它并把原文展示在日志 / 更新页错误里。原因里写清两条恢复路：① 装回支持这些迁移的较新内容版本；
    ② 停实例后从迁移前自动备份 `<home>/migration/run/<最新批次>/` 把 `diy.db`（含 `-wal/-shm`）与 `sessions/` 拷回数据根；
  · 迁移前自动备份已复用现有机制（`@diy-agent/migration` 的 `backupBeforeMigrate` / `restoreBackup`，启动路径 `openStore` 与迁移页同一份；
    保留最近 3 批）；生产副本演练用 `scripts/verify-migration-prod.mts`。
- 版本线：`@diy-agent/app-diy` 与 `@diy-agent/diy` 统一一个产品版本 —— release-please `linked-versions` 插件（group `diy-app`，components `diy` / `app-diy`）同步 bump。
- **发布**：内容包 `@diy-agent/app-diy` 走 npm（`./sha.sh publish app`（缺省 `apps/diy`）→ 发到 registry 的 `latest`）；
  与 release-please 的 Release PR 同一条发布线；发完后桌面壳「设置 → 更新 → 检查内容更新」即可拿到（`dist-tags.latest` 比当前版本大才提示）。

## 单包动作

`apps/diy/sha.sh` 单包动作（dev / staging / build / test…）—— 只动这一个包。

## 其他

- 真实 UI 验证走 CDP：`playwright-cli attach --cdp=…`（端口/数据根看 `diy home` / `diy port`）。
- 破坏性操作的应用内二次确认走 `@diy-agent/ui-shadcn` 的 Dialog 组合件（不再手写 / 不用原生 dialog）；**禁用原生 `window.confirm`**（窗口级模态：卡住整个渲染进程，且非 DOM 节点 —— 自动化点不到）。
