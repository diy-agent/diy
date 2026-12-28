# 构建与依赖规范（build-and-deps）

> 主题：产物形态、包边界、迁移、仓库卫生。**总纲见 [`README.md`](./README.md)**。
> 这一组的共同点：**源码态全绿、产物态或别人的机器上炸** —— 所以判据都尽量落在「跑一次就知道」上。

## build-config-generated：tsconfig 的构建图是生成物

**判据**：`build/tsconfig.build-all.json` 与各包 `tsconfig.build.json` 的 `composite` / `references`
由 `scripts/gen-tsconfig-build-all.mjs` 生成（人经 `./sha.sh build-pkgs` 重跑）；`--check` 下与现场重算不一致即违反。
文件不存在（clean 后 / 新 worktree）⇒ 先生成、不判漂移。

**为什么**：手改一份、另一份不跟，构建顺序与真实依赖脱节 —— 表现是「本地 build 过了、CI 编不过」或反过来。

**正例**：加包 / 改依赖后跑 `./sha.sh build-pkgs`（开头会重跑生成器），把 `tsconfig.build.json` 生成物一起提交。
**反例**：手动往某个 `references` 里补一行。

**怎么查**：`./sha.sh standards build-config-generated`。

## dist-fresh：运行时读 dist 的包，dist 不许落后于源码

**判据**：`scripts/check-dist-fresh.mjs` 用 `tsc -b <build-all> --dry` 问编译器「哪个 project 过期了」。
有落后的即违反。

**为什么**：30+ 个包的 `exports` 指向 `dist/*.js` —— 运行时读的是 dist，不是 src；而 `./sha.sh check all` 是
`tsc -b --noEmit`（只类型检查），`dev` 也不重建。2026-11-26 真事故：`@diy-agent/tools` 的 dist 停在 11-24，
少一个 `await` ⇒ 每轮第二次工具调用必被网关 400，查了大半天才发现是产物陈旧。

**为什么不用 mtime 比**：`git stash pop` / `checkout` 会刷新 src 的 mtime，而 tsc 按内容判定「不必重编」——
mtime 判法会永久假红。`tsc -b --dry` 才是权威。

**正例**：改完包跑 `./sha.sh build-pkgs`。
**反例**：改了 `pkgs.ts/` 直接 `./sha.sh dev`，跑的是旧 dist。

**怎么查**：`./sha.sh standards dist-fresh`（`--build` 透传：`./sha.sh standards dist-fresh --build` 顺手增量重建；dev 入口会自动带）。

## build-warnings：build prod 不许有构建告警

**判据**：`scripts/check-build-warnings.mjs` 在 `apps/diy` 跑三次 vite build（web / server / cli，
`--logLevel warn`，产物写临时 outDir、**不碰 `build/prod`**）：退出码非 0（构建失败）或仍然输出任何文本
（warn 级别下 vite 只吐告警）⇒ 违反。

**为什么**：构建告警（react-compiler 对着 `pkgs.ts/*/dist` 的 tsc 产物再编译一遍吐几十条
「Cannot access refs during render」、第三方 direct eval 等）**不会让 vite 退出非零** ⇒ 每次 build 刷
千行日志（烧 token）却没人发现它在长。清干净后把它当护栏挂进 check all（慢护栏，fast 跳过），
PR 前就能拦住新告警。根因修法见 `apps/diy/vite.config.ts`：react 插件 exclude
`pkgs.ts/<组>/<包>/dist`（dist 是 tsc 产物、不是 JSX 源）；node_modules 里的第三方 direct eval 用
`onwarn` 只吞那一种（自己源码里的 eval 照报）。

**正例**：清了告警再提交；新告警出现时改掉根因（确实来自第三方 node_modules 才做窄豁免）。
**反例**：把新 warning 当背景噪音，或调 logLevel / 吞掉所有 warning 混过去。

**怎么查**：`./sha.sh standards build-warnings`（约 9s；check all 里自动跑）。

## pkg-visibility：对外只有 rpc / ui

**判据**（三条）：

1. 白名单 `@diy-agent/rpc` · `@diy-agent/ui` **不许** `private: true`（带了就发不出去）。
2. 其余所有包（`pkgs.ts/**` 与 `apps/*`）**必须** `private: true`。
3. 对外包**不许依赖**内部包 —— 一旦依赖，那个内部包事实上就被发布了（使用者装对外包时 npm 会去 registry 找它 ⇒ 404 或误装同名包）。

**为什么**：可见性靠人记必错；且第 3 条在 `##460` 改名后（对外包也在 `@diy-agent/` 下）更容易误判 ——
判据按「依赖名是否在白名单里」区分，不按 scope。

**正例**：`@diy-agent/workbench-plugin` 带 `private: true`。
**反例**：`@diy-agent/rpc` 的 dependencies 里出现 `@diy-agent/dev-paths`。

**怎么查**：`./sha.sh standards pkg-visibility`（`--list` 透传看现状）。

## pkg-imports：实际 import ⊆ package.json 声明的依赖

**判据**：每个 workspace 包的**生产源码**（跳过 tests/、`*.test.*` / `*.spec.*` / `*.config.*`）
静态 `import` / `export … from` / 字面量动态 `import()` 到的包名（`import type` 也算），
必须 ⊆ 自己 package.json 的 `dependencies ∪ devDependencies ∪ peerDependencies ∪ optionalDependencies`。
node 内置、相对 / 绝对路径、自身包名不算；只看直接 import，不追传递依赖。

**为什么**：少声明一个依赖，本地 `tsc` 因为 hoist 看不出来，装完 npm 到干净环境里才炸（真审计：
chat-tools 漏声明 attachment / code-runtime / model-runtime / zod）。

**正例**：源码 `import { z } from 'zod'` ⇒ `dependencies` 里有 `zod`。
**反例**：生产源码 `import { z } from 'zod'` 但 `package.json` 没声明 `zod`。

**怎么查**：`./sha.sh standards pkg-imports`（`--list` 看现状，`--self-test` 自检，透传即可）。

## barrel-closure：`.` 入口的值 import 闭包不许含域包

**判据**：从每个包的 `exports["."]` 源码入口做值 import 闭包 BFS（跳过 `import type` / `export type`
与动态 `import()`；跨包按 exports 解析；外部包 / node 内置止步），
闭包里命中域包集合（`entity-runtime` / `work` / `kb` / `agents-chain` + 2026-12-22 起的 diy 服务端库 `diy-{runtime,storage,maintenance,observability,cli}` + 2026-12-23 起的 Electron 薄壳 + 统一命令 `diy`）即违反。
域包自身跳过；没有 `.` 源码入口的包（如 `apps/*`）跳过。

**为什么**：真事故 —— `@diy-agent/chat-tools` 的 barrel 经 `./requirements` 值 import
`@diy-agent/entity-runtime`，把 `node:sqlite` 拖进通用工具入口（第三方没法只拿一个工具而不拖整套域运行时）。
`tsc` / `oxlint` 都看不出「经由哪个包拉进来的」，只有遍历 import 图才行。

**正例**：barrel 只导出工具本体与纯判据，域相关能力留在域包或子路径。
**反例**：`index.ts` 里 `export * from './requirements'`，而后者值 import 了域包的类型/函数（非 `import type`）。

**怎么查**：`./sha.sh standards barrel-closure`（`--list` 看现状，`--self-test` 自检，透传即可）。

## runtime-closure：runtime 里的依赖闭包必须完整

> ⚠️ 已退役（2026-12-14 随 diy-app 删除）：判据对象与检查脚本均已移除，本节仅存档。

**判据**：扫 `apps/diy-app/runtime/node_modules` 里每个包的 `dependencies`，凡以 `@diy-agent/` 开头的，
必须也在同一份 runtime 里存在。`runtime/` 未生成（干净 worktree）⇒ 跳过，不算失败。

**为什么**：包能加载但依赖不在，只有运行到那行 import 才炸（`WORKSPACE_TS_DEPS` 事故），症状离根因很远。

**正例**：runtime 里 `@diy-agent/tools` 依赖的 `@diy-agent/model-catalog` 也在 `runtime/node_modules` 下。
**反例**：`package.json` 新加了一个 `@diy-agent/*` 依赖，但打包清单没同步。

**怎么查**：已退役（检查脚本已删，无命令）。

## no-foreign-link：node_modules 的软链只能指向本仓自己

**判据**：`node_modules` 里的软链接（`@diy-agent/*` 等 workspace 包）`realpath` 必须落在**本仓根**内。
`package-lock.json` 里 `link: true` 的条目逐个比对目标；多出来的、指进别的目录、或悬空的链接都算错。
只判链接目标 —— 不查 sync 印记、不报「链接缺失」（还没装依赖的新 worktree 不该因此失败）。

**为什么**（2026-12-11 用户裁）：主仓与多个 worktree 并行时，把依赖指到**另一份 checkout**（别的 worktree / 主仓 / 迁出的旧目录），那边一删链接就悬空：`npm install` 报 `EMISSINGTARGET`，
`tsc` / `vitest` 静默读到另一份代码 —— 症状是「改了没反应」，根因却不在你改的文件里。

**正例**：worktree 的 `node_modules/@diy-agent/bot → ../../pkgs.ts/agent/bot`（指向自己）。
**反例**：`ln -s /Users/you/git/diy/diy/pkgs.ts/agent/bot node_modules/@diy-agent/bot`（指向主仓），或指向 `diy.worktrees/<别的标识>`。

**怎么查**：`./sha.sh standards no-foreign-link`（`check all` 的护栏之一）。
**怎么修**：在**本仓** `rm -rf node_modules && ./sha.sh sync` 重建，不要跨仓 `npm link`。

## atomic-write：整文件覆盖写必须走 `writeFileAtomic`

**判据**：`apps/diy-app/src/main` 下整文件覆盖写（`writeFile` / `writeFileSync` 写整个文件、`fs.copyFile`
覆盖已存在文件）必须走 `core/atomic-write.ts` 的 `writeFileAtomic`；增量追加 / 建新文件不算。

**为什么**：进程在写一半时被杀 = 半份配置，下次启动读不出来，而错误发生在很远的地方（`##383`）。

**正例**：`writeFileAtomic(path, yaml.dump(doc))`。
**反例**：`writeFileSync(join(home, 'state.yaml'), yaml.dump(next))`。

**怎么查**：`./sha.sh standards atomic-write`（内含 `--self-test` 正反例自检；`./sha.sh standards atomic-write --self-test`）。

## migration-checksums：迁移指纹表要跟得上源文件

**判据**：现场重算一遍，与 `pkgs.ts/core/migration/src/checksums.generated.ts` 逐字比对；不一致即违反。

**为什么**：运行时靠这张表判断「迁移文件事后被改过」。表一旦过期，那个判断就是错的 —— 改了却没更新表 = 检查不出来。

**正例**：改迁移 → `./sha.sh migrate checksums` → 一起提交。
**反例**：只改迁移文件、忘了重新生成。

**怎么查**：`./sha.sh standards migration-checksums`。

## migration-order：迁移只能追加

**判据**：目录里 `NNN-*.ts` 编号从 001 连续递增；`index-list.ts` 的导入顺序与编号一致（`mNN` → `NNN-…`）；
导入条数 = 目录文件数。三条静态判据合起来等价于「新迁移只能加到末尾」。

**为什么**：执行顺序 = `index-list.ts` 的数组顺序，而迁移 `id` 是语义名（`entry-not-logged`），不是序号 ——
在中间插一条在代码里合法、在库上却是灾难：已跑过后续迁移的库会按数组顺序重排，
`schema_migrations.applied_at` 与实际执行顺序再也对不上（排障时还原不出「这个库当初怎么变的」）。

**正例**：新增迁移 = `087-xxx.ts` + 加到 `index-list.ts` 末尾。
**反例**：删掉一条旧迁移文件（跳号）、或把新迁移插到数组中间。

**怎么查**：`./sha.sh standards migration-order`。

## migration-gate：产物态的迁移闸门端到端

**判据**：用 `build/prod` 起真服务 + 真 HTTP，验三个场景：老库 → `mode=migrate` 且其它 API 503、迁移跑完 → `ready`；
缺记账 → `recorded=false`；全齐 → 直接 `ready`。产物没构建 ⇒ 跳过（不假装通过）。

**为什么**：2026-11-27 真事故 —— `spawn` 的是 `tsx migrate-worker.ts`，发布产物里既没有 tsx 也没有 `.ts`；
前端不等 SSE `onopen` 就 POST start。这两条在源码态全绿，`build` 之后才炸。

**正例**：迁移相关改动先 `./sha.sh build prod` 再跑这条。
**反例**：只在 `./sha.sh dev` 下验证过迁移流程。

**怎么查**：`./sha.sh standards migration-gate`（约 6~10s）。

## migration-rehearsal：改迁移前先在 prod 副本上演练

**判据**：本分支相对 `origin/main`（含工作区）动了迁移面（`pkgs.ts/core/migration/src/**` 或
`pkgs.ts/agent/entity-runtime/src/db.ts`）时，必须存在演练成功戳 `node_modules/.cache/migration-rehearsal.json`：
`ok=true`、`codeFingerprint` 与当前迁移面一致（演练后没再改文件）、`executed ≥ 1`（演练真跑了迁移）。
没动迁移面的分支直接跳过。

**为什么**：2026-12-21 事故 —— `135-project-id-uuid` 把 `work_artifacts.url` 里的旧项目链接
`/project/diy` 与 `/project/proj:diy` 改写到同一个新 UUID，撞了 `UNIQUE (chat_id, url)`，prod 启动迁移回滚。
合成单测全绿：fixture 里同一房只有一种旧写法，真实库里同一房的两种写法同时存在。
**合成数据长不出真实库的形状** —— 只有 prod 副本演练会撞上。

**正例**：
```bash
./sha.sh migrate verify                 # 自动克隆 prod 副本，源库不动；成功写戳
./sha.sh migrate verify --db ~/.diy/migration/run/<批次>/diy.db   # prod 已跑过它时用迁移前备份
```
**反例**：只跑 `:memory:` / 合成 fixture 单测就往 main 合；或演练之后又改了迁移文件（戳过期）。
**自查动作**：除了演练成功，还要逐条对一遍旧库真实数据（撞 UNIQUE 的候选对、空值、缺列）；改写到
有 UNIQUE 约束的列（`work_artifacts(chat_id,url)`、`bots(domain_type,domain_id)`、
`work_items(task_id,number)`、`task_units(task_id,number)`、`turns(entity_id,bot_id) WHERE ended_at IS NULL`、
`task_batches(task_id) WHERE status='active'`（该表 2026-12-28 随批退役））时必须先查重：先到先得，后到者合并字段再删行。

**怎么查**：`./sha.sh standards migration-rehearsal`。

## startup-nonblocking：启动 / 数据根迁移 / 启动失败不许阻断人

**判据**（任一即违反）：

1. 启动 / 迁移路径上**要人点按钮才继续**（「开始迁移」/ 另开迁移窗点确认 / 关窗就退出）。
2. 启动失败只**弹错误框 / 显红字后直接退出**（`dialog.showErrorBox` + exit），不给可恢复动作。
3. 拿**残存记录**（`app.port` / registry JSON / 旧文件）当「有没有旧实例 / 该不该迁移」的判据，
   而不是**实时探测**（候选端口 `GET /api/info` 自报 `home` / `pid`）。
4. 迁移期间**整页替换工作台**、把 agent 挡在外面；或失败只显红字没重试 / 没日志入口。

要求：探测到要迁就自动迁（先备份、失败有限次退避重试，不删数据）；旧实例自动按 `pid` 杀进程树（杀后复核）；
失败给可恢复动作（重试 / 结束占用进程 / 换端口 / 打开数据根 / 看日志 / 复制诊断）。

**为什么**：2026-12-28 c-vn7（Windows 0.4.0）真事故（批 16 / PR #1341）：
`~/.diy` 是指向旧 `D:\.diy` 的 junction、真数据在 `~/.diy2` —— 启动先弹数据根迁移页点「开始迁移」报错；
旧实例按 registry 找不到/杀不掉；迁完又停在 DB 迁移页等点按钮，迁移屏整页替换工作台（用户：「agent 咋没了」）。

**正例**：`autoSettleHomeMigration`（自动改 + 先备份 + 重试 3 次）；`findHomeInstances` 实时 `/api/info` 认 home + 自动杀进程树；
`createMigrateModeApp` 创建即自动 `start()` + 失败自动重试 2 次；app-shell `onStartupError` → 恢复窗（重试/杀占用进程/换端口/开数据根/看日志/复制诊断）；`loading` 态渲染 splash 不空白。
**反例**：迁移页等点击；`showErrorBox('diy：启动失败')` 后 `app.exit(1)`；靠 `~/.diy/dev/apps/*.json` 判旧实例；失败只一句红字。

**怎么查**：review + `./sha.sh standards migration-gate`（e2e：产物态自动开始、不用点按钮），并自查：

```bash
rg -n "showErrorBox" pkgs.ts/app apps/diy
rg -n "开始迁移" apps/diy/src pkgs.ts/app
rg -n "liveLegacyInstances|registryDir" pkgs.ts/app/diy-runtime/src
```

## exec-bit：shell 脚本在 git 索引里必须 100755

**判据**：索引里首行 shebang 是 bash/sh/zsh/dash/ksh 的文件，mode 必须是 `100755`。按 shebang 判而非后缀
（顺带覆盖 `bin/diy` 这类无扩展名入口，也不会误伤 `#!/usr/bin/env node` 的 `.ts`）。`vendor/` 不参与。

**为什么**：Windows NTFS 没有可执行位，`core.fileMode=false` 下 `git add` 新文件一律记 100644 —— 别人新 worktree
上 `./sha.sh sync` 直接 Permission denied。

**正例**：`git update-index --chmod=+x scripts/foo.sh`（在 Windows 之外的平台提交）。
**反例**：在 Windows 上新增脚本、直接 commit。

**怎么查**：`./sha.sh standards exec-bit`。

## git-state：hooksPath 与本地 main 的可解释性

**判据**（两条，**只告警不失败**）：

1. `core.hooksPath` 不指向真实目录 / 目录里没有可执行的 `pre-*` ⇒ 告警（护栏等于没装）。
2. 本地 `main` vs `origin/main` 的 ahead/behind 非零 ⇒ 告警（别人看不见你的提交）。

**为什么**：2026-11-22 main 分叉复盘发现真正的问题是**静默失效** —— 坏 hooksPath 时 git 不回退也不报错，
所有 worktree 的钩子实际都不触发。

**为什么只告警**：check 是「能不能提交」的门槛，不该被本机配置或别人的进度卡住。

**怎么查**：`./sha.sh standards git-state`。
