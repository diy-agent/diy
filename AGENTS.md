# diy — 主 monorepo

> 主线 `pkgs.ts/`（TypeScript + Electron）。`pkgs/` Python 已归档 —— 代码在，**能力已放弃**，一切以 TS 为准。

## 正文在知识库，本节只留目录

原先写在下面的正文已整体迁进**项目知识库**（真源 `.diy/knowledge/**/*.md`，多级 markdown、文件名即索引；旧 yaml 事实库 `knowledge/facts/` 已于 2026-11-19 退役）。本文件从 9.4 KB 降到 1 KB —— 那 8 KB 原本每轮都进 system，而其中大半一辈子用不到一次。

| 主题 | 是什么 | 文件 · 小节 |
|---|---|---|
| `find` | 去哪找（各包的职责与路径） | `find/find.md` · 12 |
| `entry` | 实例三态 / 端口身份 / 数据根风险 | `entry/entry.md` · 7 |
| `tool` | 命令（check / test / cli / publish / sync / dev 启动器 `run`·`app` 与各自的坑） | `tool/*.md` · 36（2 文件） |
| `sha` | sha.sh 机制：入口链路 / `#:` 注释即帮助 / `sha.def`·`sha.parse` 声明参数 / 父子命令 / `vendor/sha` 同步 | `sha/sha.md` · 8 |
| `rule` | 硬约束（类型检查入口、探针、并发、任务写入契约、worktree、提交） | `rule/*.md` · 46（8 文件） |
| `model` | 本地 agent 测试用什么模型 | `model/*.md` · 7（2 文件） |
| `observability` | **实例慢/卡/前端崩了怎么查**（`diy2 ops health` · `/api/health` · `/metrics` · 前端 RUM 与 DSN · 数据预算 · 「观测不许进业务存储」判据） | `app/observability.md` · 8 |

> 数字会漂：以 `fd .diy/knowledge -e md | wc -l` 实测为准；全量索引在 `.diy/knowledge/INDEX.md`。

**取法**（项目知识库 `.diy/knowledge` 挂在 `vars.docs` 的 `.diy/knowledge` 根下；旧 `diy2 facts` 已退役）：

- `fd .diy/knowledge -e md` — 列全部条目（路径即索引；`vars.docs` 里每条带 `size` + frontmatter `desc`）
- `rg 关键词 .diy/knowledge` — 不知道属于哪个主题时用
- `read .diy/knowledge/find/find.md` — 看正文（每篇 md 的 yaml 头有 `desc`）

⚠️ **开工前至少看一次 `find/find.md`（这功能在哪）与 `rule/*.md`（硬约束，破了要返工）** —— 这两节原本每轮自动在眼前，现在改成你主动取。漏取的代价是不知道有这条约束，不是查不到（单主题 1~3 KB，索引本身每轮常驻）。

## 验证红线（🔴 最高优先级 —— 破了就是烧钱）

**用 lab（数据拷自生产）做验证时，绝不对老会话 / 老 thread 发消息**：历史消息动辄几十万 token，
**前缀缓存基本失效** ⇒ 一条消息就极贵。手工验证 / UI 操作 / RPC 调用**一律新建 session/thread/task（空上下文）**来发，
**千万不要用老会话**。判据：要发消息的 `chatId` 必须是自己刚建的，绝不能是生产库里拷来的历史房间。

## 开发规范总纲（动代码前先看）

`docs/standards/README.md` —— 全部代码规范一张表（28 条；以 `./sha.sh standards` 实测为准）：判据 / 正文 / 检查命令 / 判定强度
（机器强判 · 棘轮存量 · 靠 review）。`./sha.sh standards [规范名]` 按规范跑核查（缺省全跑）；
`./sha.sh check all` 已把它作为一条 guard。新增规范照 README 的「新增一条规范」流程走 ——
**不许只写文档不写判据**（能机器判的别只靠 review）。

## UI（硬规则，写任何界面代码前先看）

1. **先读 `docs/standards/design.md`（UI 开发标准）** —— 色彩角色 / 字号 / 圆角 / 控件高度 / 组件选择 / Do&Don't / 已知坑全在那里。
2. **组件优先 `@diy-agent/ui-shadcn`**：`button` / `input` / `textarea` / `select` / 弹窗 / 菜单 / tab 一律用它，不手写（手写 = 一份要单独维护的焦点管理与 aria）。
3. **禁任意值**：不写 `bg-[#...]` / `text-[13px]` / `h-[38px]` / `rounded-[7px]`；只用语义变量与 Tailwind 刻度。
4. **改完 UI 必验**：`./sha.sh lab --app diy2`（**单端口无 Electron**，浏览器直开 `app.port`）+ 无横向溢出（主壳验 1200/1280，组件级在 std-lab 验 375）+ console 零错误。

> astryx 面已于 2026-11-26 **删除**（11-25 先冻结、11-26 标废弃后删）—— 现在只有 shadcn 一面，历史见 `~/.diy2/docs-archive/plans/2026-11-24-surface-parity.md` §7。

## 历史归档

- `pkgs/` 下 Python 包（`diy-core`/`diy-app`/`diy-cli`/`diy-clirpc`/`diy-test`/`diy-ui`）仅归档，不演进
- `sha-py.sh` 旧 Python 入口已废弃；主线用根 `sha.sh` + `pkgs.ts/*/sha.sh`
