# diy — 主 monorepo

> 主线 `pkgs.ts/`（TypeScript + Electron）。`pkgs/` Python 已归档 —— 代码在，**能力已放弃**，一切以 TS 为准。

## 正文在知识库，本节只留目录

原先写在下面的正文已整体迁进**项目知识库**（真源 `.diy/knowledge/**/*.md`，多级 markdown、文件名即索引；旧 yaml 事实库 `knowledge/facts/` 已于 2026-11-19 退役）。本文件从 9.4 KB 降到 1 KB —— 那 8 KB 原本每轮都进 system，而其中大半一辈子用不到一次。

| 主题 | 是什么 | 文件 |
|---|---|---|
| `where` | 总入口：什么信息去哪里查（问路）+ 各包定位（`pkg-*`） | `where/where.md` |
| `rule` | 硬约束：本地开发与验证 / 需求与批次用法 | `rule/*.md` · 2 文件 |
| `entry` | 实例三态（先问：操作谁的数据 / 谁看 UI） | `entry/entry.md` |
| `chat` | 会话与上下文：a2ui 吐 UI / entities / state / transport | `chat/*.md` · 4 文件 |
| `app` | 健康与观测怎么查 / 受管外部服务 | `app/*.md` · 2 文件 |
| `dev` | 开工与提交 / 迁移 / 轮次中断 / 缓存经济学 | `dev/*.md` · 4 文件 |
| `sha` | sha.sh 机制、改法与 vendor 同步 | `sha/sha.md` |
| `model` | 本地 agent 测试用什么模型 | `model/model.md` |
| `env` | 运行环境与开关（DIY_ENV / DIY_AUTO_SYNC / variant） | `env/env.md` |
| `kb` | journal 写作约束 / 花费计量词表 | `kb/*.md` · 2 文件 |
| `facts` | 历史档案：yaml 事实库已退役 | `facts/facts.md` |
| `rpc` / `template` | 两个包的定位 + 硬约束 | `rpc/rpc.md` · `template/template.md` |
| `ref` / `data` | diy 的 ref 镜像 / 项目里的数据文件 | `ref/diy.md` · `data/data.md` |

> 数字会漂：以 `fd .diy/knowledge -e md | wc -l` 实测为准；全量索引在 `.diy/knowledge/INDEX.md`。

**取法**（项目知识库 `.diy/knowledge` 挂在 `vars.docs` 的 `.diy/knowledge` 根下；旧 `diy facts` 已退役）：

- `fd .diy/knowledge -e md` — 列全部条目（路径即索引；`vars.docs` 里每条带 `size` + frontmatter `desc`）
- `rg 关键词 .diy/knowledge` — 不知道属于哪个主题时用
- `read .diy/knowledge/where/where.md` — 看正文（每篇 md 的 yaml 头有 `desc`）

⚠️ **开工前至少看一次 `where/where.md`（这功能在哪）与 `rule/*.md`（硬约束，破了要返工）** —— 这两节原本每轮自动在眼前，现在改成你主动取。漏取的代价是不知道有这条约束，不是查不到（单主题 1~3 KB，索引本身每轮常驻）。

## 分支模型（2026-12-29 起：单版本 mono + 冻结分支）

- **`main` = 开发主线**：所有日常 PR（功能 / 修复 / 重构 / 文档）都 base、合入 `main`。
- **`release/<major>.<minor>` = 冻结分支**（如 `release/0.5`）：从主干切出，**只收 bugfix**（新功能照常进主线），发完删分支。**不要把日常 PR base 到它**；beta 线 bug 先合 `main` 再 cherry-pick 到冻结分支。
- **主仓 checkout 在 `release/x.y` ≠ PR base 改成它**（发布流程会切主仓分支）；分支模型拿不准 → 看 `docs/toolchain.md`「发版」「版本规则」，仍不确定就问用户。

## 验证红线（🔴 最高优先级 —— 破了就是烧钱）

**用 lab（数据拷自生产）做验证时，绝不对老会话 / 老 thread 发消息**：历史消息动辄几十万 token，
**前缀缓存基本失效** ⇒ 一条消息就极贵。手工验证 / UI 操作 / RPC 调用**一律新建 session/thread/task（空上下文）**来发，
**千万不要用老会话**。判据：要发消息的 `chatId` 必须是自己刚建的，绝不能是生产库里拷来的历史房间。

## 开发规范总纲（动代码前先看）

`docs/standards/README.md` —— 全部代码规范一张表（37 条；以 `./sha.sh standards` 实测为准）：判据 / 正文 / 检查命令 / 判定强度
（机器强判 · 棘轮存量 · 靠 review）。`./sha.sh standards [规范名]` 按规范跑核查（缺省全跑）；
`./sha.sh check all` 已把它作为一条 guard。新增规范照 README 的「新增一条规范」流程走 ——
**不许只写文档不写判据**（能机器判的别只靠 review）。

## UI（硬规则，写任何界面代码前先看）

1. **先读 `docs/standards/design.md`（UI 开发标准）** —— 色彩角色 / 字号 / 圆角 / 控件高度 / 组件选择 / Do&Don't / 已知坑全在那里。
2. **组件优先 `@diy-agent/ui-shadcn`**：`button` / `input` / `textarea` / `select` / 弹窗 / 菜单 / tab 一律用它，不手写（手写 = 一份要单独维护的焦点管理与 aria）。
3. **禁任意值**：不写 `bg-[#...]` / `text-[13px]` / `h-[38px]` / `rounded-[7px]`；只用语义变量与 Tailwind 刻度。
4. **改完 UI 必验**：`./sha.sh lab --app diy`（**单端口无 Electron**，浏览器直开 `app.port`）+ 无横向溢出（主壳验 1200/1280，组件级在 std-lab 验 375）+ console 零错误。

> astryx 面已于 2026-11-26 **删除**（11-25 先冻结、11-26 标废弃后删）—— 现在只有 shadcn 一面，历史见 `~/.diy/docs-archive/plans/2026-11-24-surface-parity.md` §7。

## 暂停使用（2026-12-30）

- **flow / flow-loop：暂停使用** —— 用户 2026-12-30 定：flow 模块已暂停；flow-loop 已全局关闭
  （`flowLoop.saveSettings` → `readonly:true` + `notify:false` + `scanIntervalMs:0`，落 `~/.diy/flow/flow-loop.json`）。
  **不要再启用 / 依赖 flow-loop 的通知或自动验收**，也不要新增 flow 功能，除非用户明确要求。

## 历史归档

- `pkgs/` 下 Python 包（`diy-core`/`diy-app`/`diy-cli`/`diy-clirpc`/`diy-test`/`diy-ui`）仅归档，不演进
- `sha-py.sh` 旧 Python 入口已废弃；主线用根 `sha.sh` + `pkgs.ts/*/sha.sh`
