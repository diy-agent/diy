# 工具链：检查 / 测试 / 同步 / 发布 / Electron

> 二次披露文档：`AGENTS.md::tool.*` 只留一行触发条件，步骤与坑住这里。
> 所有入口都在 `sha.sh`（`./sha.sh --help` 看子命令）与 `sha.common.sh`（公共函数）。

## check — 提交前唯一检查

`./sha.sh check`（`all` 全量 / `std` 规范类 / `fast` 快速）串起：

1. `tsc -b tsconfig.all.json --noEmit`
2. oxlint
3. rpc 浏览器安全（`pkgs.ts/common/rpc` 不得引入 Node 能力）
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
   （当前：`pkgs.ts/agent/catalog` 的假日表）。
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
- **CLI**：`diy migrate-home [--dry-run]`（先停本机 diy 实例 = `stop --all` 口径再迁）；`diy web` **缺省不自动迁**（default-params P0）：只有显式 `--migrate-home` 才在起之前跑迁移（`ready`/`cleanup` 迁；旧家还有活实例（legacy-live）不给 `--restart` 时报错，`--restart` 先停再迁；conflict 报错）；没加 flag 时检测到可迁项 → 报错要求显式加；agent 托管（`DIY_AGENT_HOSTED`）被拒（同 #119 守卫）。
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
- **版本 = 根 `package.json` 的 `version`**（唯一版本源，形如 `0.5.0`；见下面「发版」节）。45 个包的 `package.json` version 不动，发布时 `--version` 注入发行物。
- 辅助：`./sha.sh release status`（本地 vs registry）/ `release bump …`（应急改盘上版本）——见 `scripts/release.mjs`。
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
## 发版（单版本 mono + 冻结分支；2026-12-29 起，替代 release-please）

- **版本源 = 根 `package.json` 的 `version`**（唯一，形如 `0.5.0`）。45 个包的 `package.json` version **永远不动**：发布时 `--version` 注入只写进发行物（`npm-publish*.mjs`）。
- **冻结 = `release/<major>.<minor>` 分支**：从主干切出 → 只往里合 bugfix（新功能照常进主干）→ 发完删分支。
- **发布动作不在本仓**：构建 Windows 包 → 传对象存储 → 写 feed → 更新官网下载页，全在**私有发布仓**里（本仓不出现它的名字 / 域名 / 桶 / 凭据）。
  本仓只保留：源码 + 根 version + 公开的 tag / GitHub Release。
- 两个通道（都只在冻结分支上发）：

| 通道 | 版本 | npm | 分发 | tag / Release |
|---|---|---|---|---|
| beta（内测） | `X.Y.Z-beta.N` | `--tag beta` | 下载域名 `<product>/beta.yml` | **无 tag、无 Release** |
| stable（正式） | `X.Y.Z` | `--tag latest` | `<product>/latest.yml` | 源仓 tag `vX.Y.Z` + GitHub Release |

- 客户端 electron-updater 走 generic provider：正式读 `<下载域名>/<product>/latest.yml`；app 设置「接收内测版」→ channel `beta` 读 `beta.yml`。
  URL 不写进仓：构建时由 CI 注入 `electron-builder.yml` 的 `publish.url`。
- **事务**：feed 换代是唯一提交点（之前步骤幂等可重跑，之后是收尾：npm `dist-tag add latest`、tag、GitHub Release）。
- 旧的 release-please 配置 / `release-please.yml` / `gen-release-please-config.mjs` 已删。

## 版本规则（SemVer 2.0.0 + npm dist-tag）

| 词 | 形态 | 谁生成 | 发布？ | 用途 |
|---|---|---|---|---|
| 正式版 | `X.Y.Z` | 根 `package.json` version → 发布 stable | `latest` + tag `vX.Y.Z` + feed `latest.yml` | 对外发布 |
| 内测版 | `X.Y.Z-beta.N` | 发布 beta（N 从 npm 读 +1） | `beta` dist-tag + feed `beta.yml`（无 tag） | 内测 |
| dev 构建身份 | `X.Y.Z-dev.<UTC stamp>.<sha>` | `version.ts` 构建注入 | 不发 npm | 运行时 `app_version` |

- semver 顺序：`-dev.x` < `-beta.N` < `X.Y.Z`；`npm i pkg` 拿 latest；内测 `npm i pkg@beta`。
- `latest` 永远指稳定版。

## 桌面整包分发（Windows only，2026-12-28 起）

- 只发 Windows（NSIS，未签名也能自更新）；不构建 macOS / Linux。
- 安装包 + `latest.yml` + `.blockmap` 由**私有发布仓**构建并上传对象存储；下载页由官网（私有仓）手改（无生成脚本）。
- 客户端 `pkgs.ts/app/diy/src/updater*.ts`：启动 30s 后检查一次、之后每 24h；`autoDownload=false`（只提示不自动装）；
  用户点「下载」→「更新并重启」→ 等 server `/api/idle` → `quitAndInstall()`（app-shell 退出前优雅停子进程）。
- `pkgs.ts/app/diy/electron-builder.yml` 的 `publish.provider=generic`，`url` 是占位（构建时注入）。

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
- 版本线：`@diy-agent/app-diy` 与 `@diy-agent/diy` 统一一个产品版本（整个 mono 共用一个版本号，见「发版」节）。
- **发布**：内容包 `@diy-agent/app-diy` 走 npm（`./sha.sh publish app`（缺省 `apps/diy`）→ 发到 registry 的 `latest`）；
  与正式版同一条发布线；发完后桌面壳「设置 → 更新 → 检查内容更新」才能拿到（feed version 比当前版本大才提示）。

## 单包动作

`apps/diy/sha.sh` 单包动作（dev / staging / build / test…）—— 只动这一个包。

## 其他

- 真实 UI 验证走 CDP：`playwright-cli attach --cdp=…`（端口/数据根看 `diy home --home <数据根>` / `diy port --home <数据根>`）。
- 破坏性操作的应用内二次确认走 `@diy-agent/ui-shadcn` 的 Dialog 组合件（不再手写 / 不用原生 dialog）；**禁用原生 `window.confirm`**（窗口级模态：卡住整个渲染进程，且非 DOM 节点 —— 自动化点不到）。
