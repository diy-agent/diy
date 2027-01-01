---
desc: 项目构建脚本 sha.sh 的机制、改法与 vendor/sha 同步
updated: 2026-12-23
---

## entry

`./sha.sh` 的链路只有三跳：`sha.sh` → `source sha.common.sh`（颜色 / 公共 shell 工具）→ 它再 `source vendor/sha/sha.bash`（**函数名即命令的自注册分发器**）→ `sha.sh` 里定义的每个函数就是一个命令（`build` / `test` / `lab`…）→ 末尾 `sha "$@"` 分发。所以「有哪些命令」不必读代码：`./sha.sh --help`（新版库见 `sha#help`）；「某命令怎么实现」直接 grep 同名函数即可 —— 没有注册表、没有插件扫描，函数存在就是命令存在。

（见 sha.sh:37）

## help-groups

**根帮助按用途分组（2026-11-29，##49）**：`sha.sh` 末尾覆盖了框架的 `_sha_help_list` hook —— 根路径打「日常 / 构建与产物 / 依赖与同步 / 发布 / 维护」五组，每条一行「干什么 + 什么时候用 + 跟隔壁那条的区别」；`-hh` 额外展开 vendor 的子命令；子命令层（`vendor -h`）仍走框架默认实现。

- **新增命令要记得加进某一组** —— 漏加的后果是它在 `-h` 里消失（不报错，所以很容易漏）
- 低频 / 内部命令的 desc 集中在 sha.sh 末尾「低频 / 内部命令的帮助声明」那一段，不散在各自函数上方
- 为什么用分组而不是改名：目标本是「每个仓 ≤ 8 个顶层命令」，但改名会破坏所有脚本与文档；分组在**不改名**的前提下就把「看不出该用哪个」解决了

## help

**帮助是写出来的（bed317f 起）**：紧贴函数上方的 `#:` 注释块就是帮助 —— 首行进命令列表，`#: 用法: …` 行进 usage，其余进 detail；`_` 开头的函数是内部实现，不进列表。选项/位置参数靠 `sha.def` 注册、`sha.parse` 解析（见 `sha#new`）。判据：改命令说明就改注释，不要另写文档；`./sha.sh -h` 一层、`-hh` 整棵树、`./sha.sh <cmd> -h` 看单条（含 options/arguments，自动生成）。

## new

**加命令/参数的最小动作**：① 写函数（函数名即命令；`.` 是父子分隔符，`run.lab()` → `./sha.sh run lab` 或 `./sha.sh run.lab`）；② 要选项/位置参数就在顶层写一行 `sha.def "run.lab" --opt "--slot:string=1:说明" --arg "TARGET!:说明" --desc "一句话"`（`--opt`/`--arg` 在前，`--desc` 最后；`名字!` = 必填，`名字...` = 变长）；③ 函数体内 `local slot TARGET` + `sha.parse "$@" || return $?` —— 解析结果写回同名 `local`，漏 `local` 会当场报错。`sha.parse`/`sha.def` 在 `vendor/sha/sha_opt.bash`（`sha.common.sh` 只 source 了 `sha.bash`，用到时自己补 source）。

**`--arg` 没有 `?` 写法**：只认 `名字` / `名字!`（必填）/ `名字...`（变长）/ `名字!...`。选填就是不带 `!`；写成 `TARGET?` 会报「非法位置参数定义」（框架用 `^[A-Za-z_][A-Za-z0-9_]*$` 校验名字）。

## scripts-entry

**规矩（2026-12-23）**：`scripts/*.mjs|mts|sh` **不直接跑给人和 bot 看** —— 面向人的入口一律接进 `./sha.sh` 父子命令（函数名带 `.` + `sha.def "父.子"`，默认参数给好、少写参数）；直接 `node scripts/…` 只限非正式调试。机器护栏：`check-standards.mjs` 的 G6 会拦 `docs/standards/*.md` 里直呼 `node|bash|npx tsx scripts/…` 的命令。

- 人只记这几条：`./sha.sh standards <key> [flags…]`（单条规范，flags 透传给该规范的脚本；`--list` 列规范表）；`./sha.sh migrate checksums` / `./sha.sh migrate verify`（迁移指纹 / prod 副本演练）；`./sha.sh publish app [--app <name>]`；`./sha.sh doc-stats <file>`；`./sha.sh worktrees`。
- **新增脚本**：① 函数 + `sha.def`（父子用 `.`）② 不给参数就能跑 ③ 加进 `_sha_help_list` 的某一组（漏加 = `-h` 里消失）④ 接进规范表时在 README 写一行。
- 规范类核查脚本由 `check-standards.mjs --run` 统一调度（`./sha.sh standards`），不用各自再挂顶层命令。

**没接 sha.sh 的（内部库 / 被调 / 一次性）**：

- 内部库（被别的脚本 / 构建引）：`workspace-dirs.mjs`、`build-order.mjs`、`changed-plan.mjs`、`related-tests.mjs`、`npm-publish-common.mjs`、`publish-targets.mjs`、`scripts/lib/*`、`electron-bootstrap.mjs`、`ensure-electron.mjs`、`ensure-merge-driver.mjs`
- 钩子 / 被调度：`git-hook.sh`（core.hooksPath）、`lint-env.sh`；guard 脚本（`check-*.mjs|sh`）入 `./sha.sh check all` / `./sha.sh standards <key>`；`gen-tsconfig-build-all.mjs` 由 `./sha.sh build-pkgs` 调；`seed-run-home.sh` / `seed-test-llm.mjs` 由 `./sha.sh sync` 调；`seed-diy-sample.mts` 由 `./sha.sh seed` 调（经 `apps/diy/sha.sh seed`）
- 一次性迁移 / 回填 / 实验 / 统计：`migrate-diy-home.sh`、`migrate-run-home.sh`、`migrate-persona-*.mts`、`migrate-task-fields.mts`、`backfill-tool-duration.mjs`、`backfill-cost.mts`、`exp-compact-fn.mts`、`cdp-colorscheme-demo.mts`、`facts-project.mts`、`find-orphan-tests.mjs`、`warm-wait-stats.mjs`、`doctor-env.sh`、`doctor-release.sh`、`open-on-sidecar.sh`、`watch-agents.sh`

## vendor

`vendor/sha/` 是上游 `~/git/sha`（`git@github.com:diy-agent/sha.git`）的整目录拷贝，**2026-11-28 起是 git subtree（不再是 submodule，##44）**。**本仓已升到 `bed317f`（412 行版）**：有 `#:` 注释帮助、`sha.def`/`sha.parse`、父子命令、`-hh` 全树、bash 4.3 门禁；`sha_opt.bash` 是新增的独立文件（老版本没有）。

为什么换：submodule 每次新 worktree 都要 `git submodule update --init` 走一遍网络（弱网下挂几十秒到失败），而内容本就该随 checkout 一起下来。换 subtree 后实测 `git worktree add` 4.1s 完成、零网络动作、无 `.gitmodules`、无指针要更新（`sha.common.sh` 也不再自动 init，缺了直接报怎么补）。

维护方式：
- **升级上游**：`./sha.sh vendor pull`（= `git subtree pull --prefix=vendor/sha git@github.com:diy-agent/sha.git main --squash`）—— 只在想升级时跑，需要网络
- **改 vendor 代码**：当普通文件改 → 随本仓提交；要回推上游才用 `git subtree push --prefix=vendor/sha <url> main`
- **首次导入（留档）**：`git subtree add --prefix=vendor/sha git@github.com:diy-agent/sha.git main --squash`
- `vendor/` 不进本仓的 `check-exec-bit.sh`：上游自己就有 644 的 `.bash`（`sha.bash` / `examples/*`，被 source 或显式 bash 跑），已加例外
- 弱网想从另一份 checkout 补：直接 `rsync -a --exclude .git` 覆盖 `vendor/sha/` 再正常提交

## build

`./sha.sh build` 用**目标词**区分两档产物（2026-11-29 用户裁，##48）：`dev`（缺省）只编能力包 dist，`prod` 建与用户安装同构的完整产物。

    ./sha.sh build           # = build dev / build pkgs：只 build-pkgs（开发日常，快）
    ./sha.sh build prod      # 生产完整产物（= build apps；diy = build/prod/{web,server,cli}）
    ./sha.sh build diy      # 只建某一个 app

- **能力包 dist 不是可选项**：各包 `main`/`exports` 指 dist，tsc 与 vite 都从 dist 解析，缺了就红一片
- **diy 开发不需要产物**：`./sha.sh dev` 把 vite 挂进服务端做 HMR，直接跑 TS 源码——开发时白打一遍包没有意义
- **diy-app（diy1）准备废弃**：`_build_apps` 默认跳过它；要建就显式 `./sha.sh build diy-app`
- **`link` = 安装**：先 `build prod` 再 npm link，保证全局 `diy` 与用户安装一样自带完整产物（2026-11-29：根 clean 后只跑 `build` 不会再链出半成品）
- **`ci` = 产物态流水**：clean → test → `build prod` → 列产物（迁移闸门 e2e 依赖这份产物，别再退回 build 缺省）

## check

`./sha.sh check` 是**父子命令**（2026-12-01 用户裁）：`check all` 全量 / `check std` 规范类 / `check fast` 快速；**不带组只打印用法并退 2** —— 调用点（CI / hooks / 脚本 / 文档）必须写组名。`check fast` 与 `check all` **护栏集合相同**（Work #332 u1 起：不再少跑 3 条慢护栏；本地绿 ⇒ CI 绿）。

`check all` 的执行（2026-12-20 u3 起）：`tsc -b` **独占先跑**（吃满 CPU，与护栏并行时会争抢、冷态反而从 ~19s 变成 ~22s），剩下的 oxlint / rpc 浏览器版 tsc 与全部护栏进**同一个并行池**（`_check_guards` → `_check_parallel`；`V` 主检查成功回放 `run` 命令行 + `Found …` 摘要，`G` 护栏成功静默、失败贴完整输出）。`--changed` 的受影响主检查与护栏也同池并行。判据一条没减，只是不再排队。`check-exec-bit.sh` 也从「每个脚本一次 git+awk 子进程」改成一次 `git ls-files -s` + `git grep` 在 awk 里 join（实测 ~1s → ~0.14s）。

`check std` = `scripts/check-standards.mjs --run`（按 `docs/standards/README.md` 的表跑）。**护栏清单唯一真源 = `scripts/check-guards.mjs`**（sha.sh 用 `--cmds` 取集合；`changed-plan` / `check-standards` 读同一份 —— 不再各路手写表漂移；慢护栏 `build-warnings` 有输入指纹缓存）。`test` 同样拆成 `all / unit / pkg <名> / related / e2e`。

迁移闸门 e2e（起三次真服务，原本 ~10s）带输入指纹缓存：`apps/diy/{build/prod,server,src}` 的 (路径,size,mtime) 汇总成指纹存 `node_modules/.cache/migration-gate.stamp`，命中就跳过（`--force` 强制重跑）。源码改了但没重建 → 指纹变了 → 照样跑。实测热态 18.2s → 4–8s。

## where

改命令逻辑只动 `sha.sh` 的 `app script` 段**以下**（脚本自己写着「此位置以上的全都是 bake 工具脚本，copy 走可以直接用，之下的为项目特定 cmd」）；段以上是工具层 —— `_pick_workspaces` / `_ws_run` / `exec` 这类是全 workspace 公共行为，改它们先想影响面。workspace 内部命令写在各包自己的 `sha.sh`（`pkgs.ts/*/sha.sh`、`apps/*/sha.sh`），它们同样 source 上级 `sha.common.sh`，所以包内 `./sha.sh build` 与根命令同名不同实现是常态。

（见 sha.sh:46）
