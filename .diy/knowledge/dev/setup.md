---
desc: 开工准备与提交：sync / hooks-path / 检查入口 / 提交签名与收尾 / 示例数据规矩
updated: 2026-12-27
---

## sync

新 worktree 先 `./sha.sh sync`（= `bun install` + 各包 sync + electron 二进制收成共享软链；没装 bun 的机器回落 `npm i --workspaces --include-workspace-root`）。`vendor/sha` 是 git subtree，内容随 checkout 下来——**没有子模块要 init，不碰网络**。

新 worktree 从零到能验证（2026-11-29 本机实测）：

    git worktree add ../<仓目录名>.worktrees/<标识> <base>   # ~4s，vendor/sha 已随 checkout 落地
    cd <worktree> && ./sha.sh check all                      # 首次 ~190s：bun install 15s + 54 个包 sync + tsc 冷编译 + 全部护栏
    ./sha.sh build                                           # 若 check 报「dist 落后于源码」（新 worktree 还没建过 dist）

重复跑很便宜：`./sha.sh sync` 幂等短路 ~1.2s（stamp 命中就不装），`./sha.sh check all` 热态 **4–8s**（护栏已并行、迁移 e2e 有输入指纹缓存）；只想快速看一眼用 `./sha.sh check fast`。

开发时**不需要给 apps 打产物**：diy 用 `./sha.sh dev`（vite 挂进服务端做 HMR）；`./sha.sh build` 缺省只编能力包 dist（= `build dev`），要完整生产产物（全局 `diy` / 产物态验证）才 `./sha.sh build prod`。根 `./sha.sh link` 会先 `build prod` 再 npm link，不会链出半成品。

装依赖的量级（同机同提交、先 `rm -rf node_modules`）：bun 9–15s / 幂等 0.34s / 磁盘 575M；npm 45s / 5.9s / 722M。两份 lock 并存：`bun.lock` 主用、`package-lock.json` 留给 npm 兜底（stamp 哈希两份都算）。

（见 docs/toolchain.md 的 sync 节）

## hooks-path

钩子真源在仓内 `.githooks/`（进版本控制）。本机**一次性**配置 —— **用绝对路径指主仓那份**：

    git config core.hooksPath /Users/you/git/diy/diy/.githooks

为什么不用相对路径 `.githooks`：相对路径的基准是**各工作树自己的根**（githooks(5)：钩子运行前 git 会 chdir 到非裸仓的工作树根），而 `.githooks/` 只在已 rebase 到 origin/main 的工作树里才存在 —— 未 rebase 的 worktree 上它指向不存在的目录，git **静默跳过**（2026-11-22 实测：15 个 worktree 里有 13 个处于这种无保护状态）。绝对路径指主仓那份，一次配置全 worktree 生效，不要求各自 rebase；代价是钩子内容跟主仓工作树的当前 checkout 走 —— 主仓常驻 main 时可接受（改钩子也只能从 PR 进 main）。

| 钩子 | 拦什么 | 豁免 |
|---|---|---|
| `pre-merge-commit` | 在 main 上做本地 merge（本地合并 = 不进 PR、别人看不见，等别人并了 PR 就成 main 分叉） | `DIY_ALLOW_MAIN_MERGE=1` |
| `pre-push` | 直推 main（让 main 只由 PR 前进） | `DIY_ALLOW_MAIN_PUSH=1` |
| `post-commit` | Qoder tracker（从 `.git/hooks/post-commit` 搬来；无 `~/.local/bin/qodercli` 时静默跳过） | — |

另设 `git config pull.ff only`：pull 出现分叉时**直接报错**，而不是静默造一个 merge commit（那个 merge commit 正是 2026-11-22 分叉的形态）。主仓对齐用 `git fetch && git pull --ff-only`；合入走 PR 与目录中枢 bot review（`--rebase` 只作本地兜底）。

判据：`git config --get core.hooksPath` 得那条绝对路径；任一 worktree 里 `git hook run pre-commit` 返回 0（不是 `cannot find hook`）；`./sha.sh check all` 不报「hooksPath 指向不存在的目录」；`git push --dry-run <临时 bare 仓> HEAD:main` 被拒。

验 `pre-push` 别用 `git hook run`：**git 2.49 的 `git hook run` 不转发 stdin**，脚本读不到 refs 就静默放行，看起来像「钩子失效」。要用 `git push --dry-run`（钩子照跑但不传数据），远端可以就地 `git init --bare /tmp/probe.git`。

踩坑：改动前它被设成绝对路径 `/Users/you/git/diy/.git/hooks` —— 该目录不存在（`~/git/diy` 根本不是 git 仓），而 git 对坏 hooksPath **静默不回退**：全部 worktree 的所有钩子实际都不触发，连 Qoder 的 `post-commit` 都哑着。改配置前必须先把 `.git/hooks/` 里的手写钩子搬进 `.githooks/`，否则改完就丢。

## task-write

任务文件头是权威：读侧 task show 给的就是 frontmatter；--body 只收内联正文（值形如单行路径即拒），整篇文件走 --body-file / 追加走 --append-body-file

（见 docs/task-write-contract.md:1）

## sample-data

示例 / 测试数据**不进应用启动路径**（2026-11-29 用户裁）。反例就是 diy 的 `seed()`：写死 `proj:diy` / `proj:notes` / `task:t-001` 三个常量、每次启动无条件 `saveRoom` 回去 —— 注释说「只在全新数据根里建」，实际删掉的示例房间一重启就复活。

口径：

- **diy**：示例容器住 `pkgs.ts/app/diy-maintenance/src/sample-chats.ts`（**只有** `scripts/seed-diy-sample.mts` 与 `tests/rpc.test.ts` 引用，`app.ts` / `index.ts` / `dev.ts` 不得 import）。入口 `./sha.sh seed`（= `apps/diy/sha.sh seed`），缺省种进 `run/diy/lab`，幂等、`--force` 才覆盖、**拒绝生产根** `~/.diy`。启动装配只做两件事：角色兜底（新库默认三份人格 + 某类角色被删光就补一个）与实例化库里的房间；`tests/seed-boot.test.ts` 钉住「空数据根启动后库里没有房间」。
- **判据**：要加示例数据时，先问「它会不会在没人要求时自动出现？」会 ⇒ 放 `scripts/` 或显式 API，别放启动路径。

## check-entry

`./sha.sh check` 是父子命令：`check all` 全量 / `check std` 规范类 / `check fast` 快速（tsc + lint + 廉价护栏，跳过迁移产物 e2e 与规范总表）；**不带组只打印用法**。

`check all` = 同步检查 → `tsc -b` 全仓 → oxlint → rpc 浏览器安全 → 一串护栏 → 规范索引。护栏清单看 `sha.sh` 的 `_check_full_body()`（唯一真源，别在这里抄数字 —— 会漂）与 `docs/standards/README.md`（规范表）。

## commit-signing

所有 git 操作必须 GPG 签名，失败即停并求助，禁 --no-gpg-sign

## commit-finish

分支收尾**只有一条路**（`dev-flow-pr`，含原 `dev-diy-verify` 的自检自审）：手工验证 + PR 前自审 → `git fetch origin && git rebase origin/main` → `git push -u origin $(git branch --show-current)` → `gh pr create`（正文写清改什么 / 为什么 / 怎么验 / 关联任务与需求）→ 发 review 请求给本仓库所在目录的中枢 bot（必带 PR 链接 / 任务号+批次 / worker 或租约 id / 需求口径要点 / 自审证据）。**合入由本目录中枢 bot review 后做**（`dev-flow-pr-review`：review 通过才 `gh pr merge --squash`；被打回或口径变了先关旧 PR 再开新 PR）；开发者不自己合、不本地 merge 到 main。

禁在 main 上 `git merge` 本地分支：本地 merge 不进 PR、远端看不见，期间别人并了 PR 就成 main 分叉（2026-11-22 复盘：bot 把两个主题分支 merge 进本地 main 不 push，一小时后主仓 pull 造出分叉）。

硬拦点（`.githooks/`，启用见 `dev/setup.md#hooks-path`）：

- `pre-merge-commit` —— main 上的本地 merge，除非 `DIY_ALLOW_MAIN_MERGE=1`
- `pre-push` —— 直推 main，除非 `DIY_ALLOW_MAIN_PUSH=1`
- `pull.ff only` —— pull 分叉时直接报错，不静默造 merge commit（收口用 `git pull --rebase`）

判据：收工时 `git rev-parse main` == `git rev-parse origin/main`，且 `./sha.sh check` 不报 main 漂移（scripts/check-git-state.sh）。
