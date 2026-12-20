# diy 上下文体检 + 文档 / 知识库 / skill 梳理（2026-12-20，任务 #144 / 批 1）

> 状态：候选（一次性的体检与梳理结论；数据是 2026-12-20 的实测，不保证长期成立；落地的改动在分支 `feat/144-clean-context`）。

## 0. 一句话结论

上下文结构本身健康（kb 66/66 索引对齐、无重叠、`diy2 facts status` 零问题），
但**口径漂移集中在「旧入口名」**：`diy` CLI 已删（#73），而 kb / 设备库 / skill 里仍有整片
`diy …` 命令与 `diy facts` 导航；另有「docs/plans 已迁出」「22 条规范」这类写死数字与状态过期。
本轮把仓内**确定过期**的部分修了（见 §1），其余列在 §6 按优先级排。

## 1. 已落地（分支 `feat/144-clean-context`，worktree 内）

| # | 改动 | 说明 |
|---|---|---|
| 1 | 删 `CLAUDE.md` / `GEMINI.md` / `QWEN.md` | 三者都是指向 `AGENTS.md` 的软链；`git rm` 后无引用残留（唯一提它们的是归档 Python `pkgs/diy-cli/src/diy/cli/_sync.py:955`，见 §6 P5） |
| 2 | `DESIGN.md` → `docs/standards/design.md` | 加状态行（定稿 · 2026-12-20 由仓根迁入），作为 UI 开发标准；`AGENTS.md`、`docs/standards/README.md`、`docs/standards/ui-tokens.md`、`docs/ui-inputs.md`、`docs/observability/README.md` + 11 个源码文件注释里的引用一并改成 `docs/standards/design.md`（目录内用 `./design.md`） |
| 3 | 仓 `AGENTS.md` 数字纠偏 | 规范表 `22 条 → 27 条`（`./sha.sh standards` 实测）；kb 主题表 `tool 31→36(2文件)`、`sha 5→8`、`rule 38(6文件)→46(8文件)`、`observability 7→8`；加一行「数字以 `diy2 facts status` / `brief` 实测为准」 |
| 4 | 4 个子 `AGENTS.md` 的过期导航 | `pkgs.ts/core/rpc`、`core/facts`、`core/template`、`model/catalog`：`diy facts brief X.Y`（已删的命令 + subject 语法）→ `diy2 facts brief <目录>` + `diy2 facts get <路径>#<小节>`；去掉「真源 `knowledge/facts/*.yaml`」的描述（yaml 库 2026-11-19 已退役；`.diy/knowledge/facts/` 自身标了历史档案） |
| 5 | 「docs/plans 已全部迁出」的过期表述 | `docs/standards/docs.md`、`docs/standards/README.md`、`.diy/knowledge/where/where.md`：实际 `docs/plans/` 12-16 迁出后又写回，2026-12-20 有 9 篇，`check-docs` 状态行判据仍生效 |
| 6 | `.diy/knowledge/where/where.md`（信息地图）命令面换代 | 全篇 `diy` 客户端命令（agent / cmd / config / history / job / task 6 节）已随 #73 删除 → 改成 `api.*`（run_code）与 `diy2 --help` 的实际面；`updated` 与 `INDEX.md` 的日期同步 |

检查：

- `node scripts/check-standards.mjs` ✓（27 条，护栏区 19 个脚本都在表里）
- `node scripts/check-docs.mjs` ✓（9 篇 · 手抄数字 0/0）
- `npx tsx scripts/check-specs.mts` ✓（G1/G2 0 error；⚠ G3 新 3 条未收录，见 §6 P6）
- `diy2 facts status` ✓（project 66 条 / 515 节 / 262,762 B；global 13 条 / 98 节 / 39,397 B；overlap 0；problems []）

## 2. 上下文体检（本会话 step 26 实测）

| 段 | 字节 | 说明 |
|---|---:|---|
| system 合计 | 48,667 | preamble 7,059 · help 12,646 · vars 27,769（system 指纹 `a8a6a90064f7`，本轮内未变） |
| tools | 40,434 | 工具 description（固定成本） |
| messages | 249,340 | 本轮跑到 26 步时（会随轮次增长） |

`vars` 27.8 KB 的主要构成（按文件/渲染估算）：

| 单元 | 大小 | 说明 |
|---|---|---|
| `agent_md_chain` | **14,170 B**（4 层：4,542 + 3,374 + 2,130 + 4,124） | 每轮常驻，占 vars 的约一半 |
| `kb` 索引（.diy/ 的目录清单） | ≈ 2.5 KB | 只有目录/文件数，不含正文 |
| `api` 清单 | ≈ 1.5–2 KB | 23 域（含 1 层子域）· 108 方法 |
| `skills` 清单 | ≈ 1.5 KB | 21 个 skill 的 description（原文合计 1,506 B） |
| `docs` 索引 / `guard` / `history` / `cwd` / … | ≈ 3–4 KB | — |

结论：常驻成本的大头有两个——**AGENTS.md 链 14 KB** 与**工具描述 40 KB**；kb 正文不进常驻（按需 `diy2 facts`）。
链上 4 层里 `~/AGENTS.md`(4.5 KB) 的「每轮都必须生效」与设备库 `~/.diy2/knowledge/rule/*`、`dev/*` 的内容有重复（同一约束两处写），是最大可压点（见 §6 P9）。

## 3. AGENTS.md 链梳理

| 层 | 文件 | 字节 | 观察 |
|---|---|---:|---|
| L0 | `~/AGENTS.md` | 4,542 | 每轮必生效 + 图表优先表 + 腾讯云成本红线 + 非 diy 项目提示 |
| L1 | `~/git/AGENTS.md` | 3,374 | worktree 6 条 rule（含 2026-10/11/12 三次裁决的历史长注）+ proj 清单 |
| L2 | `~/git/diy/AGENTS.md` | 2,130 | 知识库取法 + GPG + pkgs 归档；**「设备库那 11 个文件」过期（实际 13）**；「7.3 KB → 约 1.5 KB」实际 2.1 KB |
| L3 | 仓 `AGENTS.md` | 4,124 | kb 主题表 + standards 总纲 + UI 硬规则（已修数字，见 §1） |
| 子层 | `pkgs.ts/**` 6 个 | 13,434 | `ui/shadcn` 4.5 KB 最大；4 个已修旧入口（§1），`agent/attachment` 本来就对 |
| 子层 | `pkgs/**` 4 个（归档） | 18,236 | **Python 归档包，不再演进，但 AGENTS.md 还在**（`diy-cli/llm`×2、`diy-clirpc`、`diy-ui`）——归档目录里的上下文噪音 |

另外：
- `pkgs.ts` 下有 ~20 个包，只有 6 个有 `AGENTS.md`（缺的多数靠根文件 + kb）；不是问题，但「谁有/谁没有」没有索引。
- 4 个 `pkgs/*/AGENTS.md` 与 1 个归档脚本（`_sync.py:manage_agent_symlinks` 会重建 `CLAUDE/GEMINI/QWEN.md`）是「删了还会回来」的隐患，见 §6 P5。

## 4. 知识库 kb 梳理

规模（`diy2 facts status`）：

| 库 | 条目 | 小节 | 字节 | problems |
|---|---:|---:|---:|---|
| 项目 `.diy/knowledge` | 66 | 515 | 262,762 | [] |
| 设备 `~/.diy2/knowledge` | 13 | 98 | 39,397 | [] |

（两份无重叠；`INDEX.md` 66/66 与实际文件完全对齐，无孤儿行。）

**大目录**：`app/` 126 KB（15 篇，含 `find.md` 36 节、`dev.md` 18 节、`rule.md` 27 节）、`chat/` 22 KB、`dev/` 18 KB、`flow/` 17 KB、`plan/` 16 KB。
`diy2 facts` 是读时投影（brief/get/find），不常驻；`vars.kb` 只给目录清单。

问题：

| 编号 | 现象 | 证据 | 建议 |
|---|---|---|---|
| K1 | **知识库写入口缺位** | `diy kb write \| move \| index` 已随 `diy` 一起删；`@diy-agent/kb` 的 `writeEntry/writeIndex/moveEntry` 没有任何 CLI/RPC 调用方；`INDEX.md` 头注仍写「自动生成（`diy kb index`），勿手改」→ 现在只能手改 md 再手改 INDEX | 给 `diy2 facts` 加一个写/重建子命令（或 `diy2 kb index`），或改口径为「手改 md + 跑生成器」，并把 `INDEX.md` 头注改对 |
| K2 | **旧 CLI 命令面残留** | kb 里另有多处 `diy facts`/`diy journal`/`diy kb`/`diy.sh`：`facts/cli.md`、`facts/rule.md`、`facts/find.md`、`find/find.md`、`entry/entry.md`（原 `app/rule.md` 已随 9d5de8cad 删除；已改的 where 除外）；设备库 `rule/rule.md` 的 `task-three-layers` / `knowledge-placement` 仍用 `diy facts` / `diy journal` / `任务级库`（yaml 已退役） | 做一轮「`diy ` 旧命令清点」；`diy2 facts find` / rg 扫 `[^2]diy ` 一次性修 |
| K3 | **出处标注大面积悬空** | 301 处 `（见 <sha>:<path>:<line>）`，**22 个目标文件已不存在**：`pkgs.ts/diy-app/AGENTS.md` 146 次、`diy-flow/AGENTS.md` 50 次、`diy-facts/AGENTS.md` 18 次、`diy-talk/...` 12、`diy-ui/...` 11、`diy-template/...` 11、`diy-dev/...` 10（`flow/*.md` 全篇）、`~/.diy2/docs-archive/plans/*` 26 次；另有 68 条仓内路径引用里 **46 条（39 个不同路径）不存在**（`scripts/electron-dev.mts`、`tests/core/*.test.ts`、`apps/diy-app/...` 等） | 老路径多为迁移前的包名（`diy-app`→`app`、`diy-flow`→`flow` 等）与已删测试；`facts/`、`plan/`、`flow/` 这些「历史档案」标清，主路径引用做一次替换；再考虑脚本兜底（见 §6 P11） |
| K4 | `diy2 facts status` 只查结构不查内容 | `problems: []` 但上面 K2/K3 一堆；`diy2 facts status` 的判据不含「引用的路径不存在」「旧命令名」 | 把「stale 检查」做进 `scripts/check-kb.mjs` 并挂 `./sha.sh check` |

## 5. skill 梳理（diy / dev 相关）

位置：用户级 `~/.agents/skills/`（**独立 git 仓 `/Users/ccc/.agents`**，不在本仓）共 16 个；仓内 `.agents/skills/a2ui` 1 个。

| skill | 体积 | 结论 |
|---|---:|---|
| `diy-dev` | 7.5 KB + 3 refs（存在 ✓） | **多处 `./diy.sh` 已不存在**（verify 段「CLI 变更：`./diy.sh <域> <命令>` 实跑」「`./diy.sh ui inspect`」）→ 应改 `api.*` / `diy2` CLI；`diy2 facts` 用法本身对；流程与 requirements 批次契约未衔接（「plan → … → commit」没提批次/验收） |
| `diy-cli` | 2.9 KB | 数字过时：「18 域 82 方法」→ 实测 **23 域 108 方法**（`apiHelp()` 9,573 B）；「`diy` 客户端已随 #73 删除」正确；未提 `diy2 facts` 命令行这一常用面 |
| `dev-loop` | 2.3 KB | loop 流程本身 ok；未提**需求批次验收**（全 AI 标 done、人点验收、正文要写「批 N 等你验收」），复审/提 PR 也没提 GPG 签名 |
| `dev-commit` | 4.0 KB | 通用版**缺 diy 硬约束**：`git commit -S` GPG 签名、禁 `--no-gpg-sign`、提交前 `./sha.sh check`、`gh` 在 `~/.local/bin`；且与 `diy-dev` 的 commit 段重复（两份口径） |
| `a2ui`（仓 `.agents/skills`） | 3.7 KB | 与 kb `chat/a2ui.md` 互补（skill 讲触发与用法、kb 讲字段细节）✓；`.agents/README.md` 只有一句话，没写「skills 由 npx skills install 维护」的版本/来源 |
| 其他（c-*、git-*、playwright-cli、langfuse 等） | — | 不属于 diy/dev 主缝；只提一句 `git-hygiene-audit`/`git-check-merged-branch` 与 `diy-dev` 有部分重叠 |

> skill 改动**未落地**：它们在 `/Users/ccc/.agents`（另一个 git 仓、用户级），要改应在那边开 worktree、走同样的检查与提交（或你点头我直接改）。

## 6. 问题与优化点（按优先级，未落地）

**P0**

1. **kb 写入口缺位**（K1）——写知识只能手改 md + 手改 INDEX 生成物（且头注说勿手改）。给 `diy2` 补 `kb` 写/索引入口，或把生成器接进 `./sha.sh`。
2. **旧 CLI 名清点**（K2）——`diy`（已删）的命令面还散在 kb、设备库、skill 里；`which diy` 为空（`~/.local/opt/node/current/bin/diy` 是**悬空软链**，`diy-app` 同）→ 顺手删这两个悬空软链。

**P1**

3. **设备知识库过期**：`~/.diy2/knowledge/rule/rule.md`（`diy facts`/`diy journal`/任务级 yaml 库）、`dev/dev.md`（`~/.diy/` 真配置路径——现在是 `~/.diy2`；「`./sha.sh lab` 已弃用、一律 `./sha.sh run`」——仓里现态是 `sha.sh lab` 存在、`run` 不在）；`~/git/diy/AGENTS.md` 的「设备库 11 个文件」→ 13。
4. **kb 死链**（K3）——301 出处标注里 22 个目标不存在；68 个仓内路径引用中 46 个不存在。优先修主路径（非历史档案）。
5. **归档残留**：`pkgs/**` 4 个 `AGENTS.md`（18 KB）建议删；（归档 Python `pkgs/diy-cli/src/diy/cli/_sync.py` 的 `manage_agent_symlinks` 会重新造 `CLAUDE/GEMINI/QWEN.md`，不删隔绝不干净，至少注释/记录）。
6. **`~/SPECS.md` 索引漂移**：3 条链上有、表里没有（`rule.worktree-naming`、`rule.worktree-no-link`、`proj.cloud`）——`npx tsx scripts/check-specs.mts --update-baseline` 或补表。

**P2**

7. **skill 修订**（§5）：`diy-dev` 过期 `./diy.sh`、`diy-cli` 数字、`dev-commit` 补 GPG/check、`dev-loop` 补批次验收——在 `~/.agents` 仓里做。
8. **`AGENTS.md` 层间去重**：`~/AGENTS.md`「每轮必须生效」6 条（语言/验证/清单落结构化/中文）与设备 kb `rule/rule.md`、`dev/dev.md` 的同类条目重复（同一约束两份，改时易漂）；建议只留一处，另一处只留指针。`~/git/AGENTS.md` 的 worktree 规则带很长历史注，可压到「判据 + 一例 + 指针」。
9. **数字漂移**：写死的数字（22/27 条规范、文件/节数、11→13 个文件、7.3KB→1.5KB、18 域 82 方法）已经多次翻车——少写数字，或写「以命令实测为准」（本轮已给 AGENTS.md 加了一句），能机器核的就加脚本。

**P3（建议新增护栏）**

10. **`scripts/check-kb.mjs`**：扫 `.diy/knowledge` 与 `~/.diy2/knowledge`（存在时）——`diy ` 旧命令、`见 <sha>:<path>` 目标不存在、反引号里的仓内路径不存在、INDEX 与实际对齐；挂进 `./sha.sh check std`。现有 `diy2 facts status` 只查结构（条目数/字节/重叠）。
11. **规范表数字**：`AGENTS.md` 里的「27 条 / 各主题文件·节数」可由 `./sha.sh check` 的某个脚本或 `diy2 facts status` 交叉核（可选，低优先）。

## 7. 待定 / 未做

- `./sha.sh check`（全量）未跑：worktree 未 sync 依赖；本轮改动只有文档 + 注释（无逻辑）。
- `~/.agents` skill、`~/.diy2/knowledge` 设备库、`~/SPECS.md`、`pkgs/` 归档 AGENTS.md、悬空 bin 软链——都没动，等你定。
- `DESIGN.md` 的 18 处引用里，源码注释用的是 `docs/standards/design.md §x`（人类可读的路径，非相对链接）；如果想让 gtp 化/可跳转可再调。
