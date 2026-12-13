# 工具链：检查 / 测试 / 同步 / 发布 / Electron

> 二次披露文档：`AGENTS.md::tool.*` 只留一行触发条件，步骤与坑住这里。
> 所有入口都在 `sha.sh`（`./sha.sh --help` 看子命令）与 `sha.common.sh`（公共函数）。

## check — 提交前唯一检查

`./sha.sh check` 串起：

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

- `./sha.sh test` 全仓 · `./sha.sh test-unit` 快测（不起 Electron）。
- 意图测试：`apps/diy-app/sha.sh test-intent [片段...]` —— 位置参数**过滤文件**（短名补 `tests/cli.intent.` 前缀，如 `test-intent ui-find`；带 `/` 或 `.test.ts` 原样传），无参才全量。
- 需求契约 = 意图测试：`apps/diy-app/tests/cli.intent.*.test.ts` + `diy-template` / `diy-talk` / `diy-flow` 的 `tests/intent.*`。

## sync — 新开 worktree 第一件事

`./sha.sh sync` = `bun install` + 各包 sync + electron 二进制收成共享软链。

- **装依赖走 bun**（2026-11-28 起，##44）：本机实测清空 `node_modules` 重装 4.5s（npm 45s）、幂等重跑 0.34s（npm 5.9s），且 bun 的 hoisted 布局与 npm 一致，`scripts/check-sync.mjs` 那套读 `package-lock.json` 的判据不用改。没装 bun 的机器回落 `npm i --workspaces --include-workspace-root`。
- 历史坑（npm 时代）：`--include-workspace-root` **不能省** —— 光 `npm i --workspaces` 只装 workspace、漏装根 `package.json` 依赖（`remark-gfm` 等），干净 worktree 上必现 build 解析失败。bun 按 workspaces 装且根依赖一起装，不存在这个问题。
- 两份 lock 并存：`bun.lock`（主用）+ `package-lock.json`（npm 兜底）；stamp 哈希把两份都算进去，改哪份都会触发重装。
- **不再投影真配置**（2026-11-23 起）：`~/.diy` 的 4 份（`model.yaml` / `context.yaml` / `personas.yaml` / `providers.custom.yaml`）是真源，各 app 直读。以前投影到 `build/<variant>/home/` 的副本已取消（N 份含 key 的副本 + 与产物树混住）。seed 只种示例数据。

## sync-gate — 入口自动过闸（`scripts/check-sync.mjs`）

build / check / test / lab 入口先跑只读快检：workspace 链接缺失或过期 + sync 印记 `node_modules/.diy-sync.stamp` 落后。（`vendor/sha` 2026-11-28 起是 git subtree，内容随 checkout 下来，不再有「submodule 未 init」这条判据；真缺了由 `sha.common.sh` 的入口硬门直接报。）命中即自动跑 `sync-deps`（= `sync` 去掉 dev 数据根投影）。electron `dist` / `path.txt` 只提示不判定（由 `sync-deps` 的 `ensure-electron` 补；`npm i` 只补缺失、清不了改名残留，故 `sync-deps` 里另跑 `--fix` 精准清）。

`DIY_AUTO_SYNC=0` 关掉自动修（改为报错）；`./sha.sh sync-status` 只看状态。

## electron — 43 无 postinstall

- `require('electron')` 时二进制缺就在**当时进程里**下载、**无超时**：症状＝静默卡死数分钟、CPU 0%，日志看着像「在跑」。
- `dist` 是**悬空软链**（store 被缓存清理工具删）时更糟：自带 `install.js` 直接失败 `failed to create destination …: File exists`，并误导「删掉 node_modules/electron」，**不会自己重下**。
- 布局收口在 `scripts/ensure-electron.mjs`：全机一份 store + worktree 的 `dist` 只留软链 + 补 `path.txt`。
- 跑点：`sync-deps` 末尾自动跑且**不联网**；`apps/diy-app/sha.sh` 的 `lab|test-intent|start` 起 Electron 前硬校验；**CLI 两条入口**（`diy.sh` / `bin/diy`）先过 `scripts/ensure-electron-if-needed.sh`（纯 bash 快检，就绪零 node 开销）—— CLI 顶层 `import electronPath from "electron"`，**每条命令**都经它。
- **缓存里明明有 zip 却重下**：`@electron/get` 缓存键 = 下载 URL 目录的 sha256；`~/.npmrc` 的 `electron_mirror` 只在 npm 上下文生效（运行时直接 node 没有 `npm_config_electron_mirror`）⇒ 走 GitHub 键必 miss。`ensure-electron` 显式读 npmrc 把镜像传下去，键才与 npm 安装时一致。
- **发行 CLI 不走惰性下载**（##478）：`diy2` 用 `scripts/electron-bootstrap.mjs` 自己收口 —— 每个阶段先打印、镜像**并发探测**（各 3s 超时，逐个 ✓/✗ + 毫秒）、选**最快**的源、下载带百分比/速度/ETA、sha256 校验、解压心跳（静默 ≤ 2s）。`scripts/ensure-electron.mjs` 与它共用同一份探测/下载实现。
- 开关 / store 位置详见脚本头注。

## dist — 发布打包（根入口）

`./sha.sh dist [--app <name>] [--skip-gen] [-- <app dist 参数>]`

> 概念边界（2026-11-29）：**`build prod` = 生产完整产物（不打包）**，`dist` = gen + 生产构建 + 安装包。
> 只想让全局 `diy2` 与用户安装同构、不需要安装包时，跑 `./sha.sh build prod` 即可。

一次性做完发布前打包，顺序固定：

1. **gen**：机器发现——所有 `sha.sh` 里声明了 `gen()` 的 workspace 都重算
   （当前：`pkgs.ts/model/catalog` 的假日表）。
   生成物有更新会提示一起提交；离线可用 `--skip-gen`。
2. **build-pkgs**：先编能力包 `dist/`（apps 的 build 读它）。
3. **app dist**：`apps/*` 里声明了 `dist()` 的跑 `sha.sh dist`（diy-app = electron-builder，
   产物在 `apps/diy-app/release/`）；没有 `dist()` 但声明了 `build()` 的至少 build（diy2 =
   `build/prod/`）。`--app` 可只打一个；`--` 之后的参数原样透传（如 electron-builder `--mac`）。

它只打包、不上传；上传仍走 `./sha.sh publish` / app 的 `npm-publish-app.mjs`。

## publish — npm（`@diy-agent` scope）

- 根 `./sha.sh publish [--dry-run]` → 清单 **`scripts/publish-targets.mjs`**（唯一来源；`release` 工具共用）：`diy-rpc` / `diy-ui` / session / session-store-jsonl / workbench / workbench-ui / model-catalog / model-config-page / llm-provider / bot / workbench-plugin / dev-paths（`apps/diy2` 在这个清单里 —— 它是 bundle 形态的 app，口径见下面 app publish；其余应用不在这里面）。
- **改版本**：`./sha.sh release status`（本地 vs registry）/ `release bump patch|minor|major [--only a,b] [--set 包=版本]`（改包版本 + 同步内部依赖范围 + `package-lock.json` + sync 印记；**不提交、不发包**）——见 `scripts/release.mjs`。
- 能力包 publish = `tsc -p tsconfig.build.json` + `scripts/npm-publish.mjs`：在 `dist/` 生成发行版 `package.json`（`exports` 指 `*.js` + `.d.ts`）→ `npm publish dist`。**产物目录只有 `build/` 与 `dist/` 两种**（2026-11-15 起老包的 `lib/` 也迁完了；`.gitignore` 不再拦 `lib/`，落错地方会以未跟踪文件露出来）。
- app publish = `node scripts/npm-publish-app.mjs apps/<app>`：把 `bin/` + `build/prod/` 组装到 `dist/` → `npm publish dist`（产物根固定 `build/prod`；`apps/chat` 已在 #478 删除）。按产物**自动识别两种布局**：
  - electron 形态（`build/prod/{main,preload,renderer}`，`apps/diy-app`）：`main=./build/main/index.mjs`，`files=[bin/, build/]`；
  - bundle 形态（`build/prod/{web,server,cli}`，`apps/diy2`）：server/cli 是单文件 ESM，依赖全部内联，所以发行物**剥除 `dependencies`** —— 仓内那些 `@diy-agent/*` 是构建期依赖、registry 上不存在，留着会让 `npm i -g` 直接 404。
- 仓内 `package.json` 恒指 `src/*.ts`；`private:true` 是**非白名单包**的护栏（白名单包必须不带它，否则 publish 被直接拒）；发行物由脚本剥离 `private`。
- **仓内依赖改写**：仓内写 `*` / `workspace:*`，发布时统一改成 `^${仓内版本}`（唯一实现在 `scripts/npm-publish-common.mjs`）。不改写就会装回旧版 —— ##478 之前出过事：chat-page（当时还存在）依赖 `ui: ^0.1.0` 而 ui 已是 0.2.0，用户装到的是旧 ui。
- **可重复跑**：发布前 `npm view <name>@<version>` 探一下，已存在就跳过（npm 不允许重发同版本），部分失败后直接重跑整条即可。
- app 的 `bin/` 必须**入库**：##478 事故 = app-chat@0.1.0 是手工攒 `dist/` 发的，`bin/diy2.mjs` 只存在于某台机器的磁盘上，仓库里没有 ⇒ 发布形态无从修。
- 认证 `NPM_PUBLISH_TOKEN`（环境变量或 `~/.bashrc`）；CI 无则跳过而非报错。registry 恒指 `registry.npmjs.org`（本机 `~/.npmrc` 的淘宝镜像会被临时 userconfig 覆盖）。

## 单包动作

`apps/diy-app/sha.sh lab|build|test|cli` —— 只动这一个包。

## 其他

- 真实 UI 验证走 CDP：`playwright-cli attach --cdp=…`（取值见 `diy getAppInfo`）。
- 环境变量 → provider 导入候选（只列不写；UI 模型页提示条 / `diy llmConfig scanEnv|importEnv`）→ `apps/diy-app/src/main/core/model-import.ts`。
- 破坏性操作的应用内二次确认走 `renderer_solid/components/ConfirmDialog.tsx`；**禁用原生 `window.confirm`**（窗口级模态：卡住整个渲染进程，且非 DOM 节点 —— 自动化点不到）。
