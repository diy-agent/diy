---
desc: diy2 的存储分层：身份由域表回答 / tasks·projects 真源 / 插件数据归插件；编号与 id 规则
updated: 2026-12-16
---

## 结构

`openStore` 里现在的分层（**没有 `entities` 身份表了**，2026-12-11 u249 / 迁移 093 删的）：

- **存在性由四张域表回答**：`tasks` / `projects` / `flow_runs` / `bots`。一个 id 能不能被引用，
  就是「这四张里有一行」—— 没有单独的「身份表」要先写一行。
- **`tasks` / `projects` / `flow_runs`**：真源。标题、编号、正文、状态、`workspace` 都是真列。
- **`entity_links(from_id, to_id, kind)`**：关系（替代父子）。`linksOf(id)` 同时给 `out` 与 `in`
  （不写反向）。core kind：`related` / `blocks` / `duplicate`；插件自定义必须 `<plugin_id>/<kind>`。
  `blocks` 建边前查环（A→B→…→A 会让两边永远等对方）；`related` 不查。自连、任一端认不出 → 拒绝。
  （`entities` 删了之后它没有外键了 —— 两端是裸 id。）
- **记录表**（`chat_entries` / `chat_asks` / `chat_deliveries` / `work_journal` / `agent_turns`）：
  属于某个房 / bot、无独立身份、不参与引用。**都没有外键** —— 删房时逐张点名清（`deleteChat`）。

插件实体：payload 在 `<数据根>/plugins/<plugin_id>/` —— 宿主不碰。
**插件注册表不是 DB 表**：启动时加载 manifest（`package.json` 的 `diy` 段）得到内存模型
（`@diy-agent/workbench-plugin` 的 `createPluginRegistry`），装了什么来自加载结果；
将来记安装来源用 `<数据根>/plugins.json`，仍不是表。清单身份 = 包名，实体类型全名 `<包名>/<局部名>`。

## 提问（ask）

`asks(ask_id, entity_id, at, request, state, answer, reason, settled_at)`。

- **待答状态必须落库**：ask 不阻塞，run 早已结束；只在内存里的话进程一重启卡片就消失，
  而模型那边以为问过了。房间装配时 `AskGate.restore()` 从这张表恢复 pending + 最近 50 条已收尾。
- 恢复的 pending **不重装超时定时器**（老提问不会因为重启被悄悄作废）。
- 删房连带清（`deleteChat`）。

## 事件流（已退场）

`events(seq, at, event, subject, actor, data)` 曾经是「什么发生了什么」的唯一流水。
2026-12-12 起它**整张表都没了**（u254 停写 → u271 迁移 101 删表）：

- 日志 → `work_journal(chat_id, at, kind, text, requirement)`（u252，迁移 094）
- 账本变更 → 旧事件表（u253，后退役；现以 `work_requirements` + `work_batches` 为准）
- 提问 → `asks`（u242，迁移 090）；投递终态 → `deliveries.state`（本就是真源）
- 时间线要看的 → `entity_items`

那条判据值得留着：**「这条记录被删掉，哪个页面会坏？」——答不出来就不该再往里写。**

## id 与编号

- 新 id `newEntityId()`（UUIDv7）；**旧 id 不重写**（`proj:diy`、`task-mwj3x9` 原样留着）。
- `counters.next` 独立于任务行 ⇒ 删任务不回收号；改项目 / 改目录也不换号。
- 类型：core 闭合 `project|task|bot|workflow`；插件 `<npm 包名>/<局部名>`（`@acme/github/issue`、`x/issue`）。
  判据见 `src/id.ts` 的 `splitPluginType`（含 `@` 或 `/` ⇒ 插件）。

## 任务目录

`<数据根>/tasks/2026-11-21/<id>/` —— 日期取**创建日**（本地时区），之后永不移动：

（2026-12-21：`task.md` 导出物已删 —— `work_tasks` 是唯一真源；存量文件首次启动时清掉。）
- `journal.jsonl`：append-only，一行 `{seq,at,kind,text}`。
- `artifacts/`：截图 / 日志等产物。
- 删任务 → 整个目录挪进 `tasks/_trash/<日期>-<id>`，**不删产物**。
- 路径由 `(createdAt, id)` 推出（不存列）；id 里的 `:` 换成 `-`（Windows 非法）。
- `tasks.updated_at` 只在内容真变时盖章（启动全量重存不算）。

## Chat 的形状（原「Room 兼容层」）

2026-12-13（u267）之后协议里叫 `Chat`（`Room` 系全改）：`{ id, type, data, botId }` ——
2026-12-14 #73 把 `members: ChatMember[]` 换成**单值 `botId`**（一个对话一个 bot，成员表没有了），
`ChatView` 是下发给 UI 的摊平形状（没有 `data`）。服务端 `store` 仍做单向映射
（`title↔data.title`、`name↔data.name`、`summary↔data.desc`、`workspace↔data.dir`、
`project_id↔data.projectId`、`status/closed_at↔data.status/closedAt`）。

`Chat` 本身**没有 `name`**（2026-11-22 裁）：房是虚拟概念，显示名来自容器 ——
任务是 `data.title`、项目是 `data.name`，其它退主成员的 bot 名。另有两个**只读投影**：
`data.number`（任务号）与 `data.taskDir`（产物目录）—— 回写时忽略。`data` 里其它键**不读也不写**。

**一个任务/项目一个 bot**（u246）：`Chat.botId` 就是 `bots` 表里 `domain_id` 指这个对话的那行
（2026-12-16 #11 起 bot id 是独立 UUIDv7，与领域 id 脱钩）。没有「成员」这一层。
`saveChat` 只接受 project / task。

## 正文引用记号（chip）

Markdown 正文里的引用记号由 `pkgs.ts/ui/entity-chat/src/markdown/citationRefs.ts` 识别 → `CiteChip` 画成可悬停 chip（2026-12-20 统一口径）：

| 写法 | 指向 | 备注 |
| --- | --- | --- |
| `#B2` | 批 2 | 批号（`#批2` 的缩写）；悬停看标题 / 状态，点击在左栏定位那张批卡片 |
| `#R3` | 需求 3 | 需求编号（`#需求3` 的缩写；旧写法 `u3` 仍兼容）；点击在左栏定位 |
| `t23` | 任务 23 | 侧栏任务行（点击定位） |
| `#2` / `PR #787` / `gh#787` | GitHub PR / issue | 裸 `#` 留给 GitHub |
| `docs/x.md` | 仓库文件 | 悬停看路径，点击交给宿主 |
| `[显示](mention:<type>:<id>)` | 任务 / 项目提及 | 输入框 `@` 选中形成的富文本 chip（`type` = task / project，`id` = 实体 id；稳定记号，可全文替换重构）；旧 `@1` 仍兼容；`mentions` 结构化 |

系统输出约定（`@diy-agent/agent` 的 `OUTPUT_CONVENTIONS`）与测试（`citationRefs.test.ts` / `citationMarkdown.test.tsx`）同口径；改语法时三处一起改。

## 迁移

老库 `rooms` 逐行搬进域表（幂等、编号沿用）。当年留档的 `rooms_v0` / `bots_v0` /
`journal_entries_v0` 也已随迁移 101（u271）删掉 —— 留档表的口径是「留到对账对象不再变」，
不是留到天荒地老（u259）。状态归一：`todo/doing → open`、`done → closed`。

设计全文 `~/.diy2/docs-archive/plans/2026-11-21-identity.md`。
