# 存什么：状态 vs 内容 vs 调试（2026-12-11 探索稿）

> 状态：草稿 —— 只回答「要满足**非重放**构建 UI，我们得存哪些事实」；不涉及实现顺序。
>
> 用户方向（2026-12-11）：
> **不追求「所有事件可回放」**（dsh / diy1 那条路太复杂）。事件只存 UI / 需求要的数据；
> 其余事件只在**运行时内存**里流转，不为它们承担存储兼容性。调试一律向 otel / trace 看齐。
> 页面上要恢复的东西尽量是**状态性的、简单的**，避免 start/end 式的重放。
> <!-- numbers-ok: 2026-12-11 对 ~/.diy2（sessions/log/runs/blobs 目录 du）的一次性盘点；数字只作量级参考 -->

## 1. 三条判据

1. **页面要「现在是什么」** → 存**状态**：一张表、可 UPDATE、读一次就是全部答案（`flow_runs.status`、`turns.ended_at`、`deliveries.state`）。
2. **页面要「发生过什么」** → 存**内容**：append-only 的列表，但语义是「消息 / 记录」，不是「事件流」（`entity_items`、`journal_entries`、`artifacts`）。
3. **只有排障要** → **不落业务库**：走 `log/` + otel trace（每请求三段摘要、每步 usage、token 级事件…）。

一条自我检查：**「这条记录如果被删掉，哪个页面会坏？」** 答不出来 = 它只是调试日志。

## 2. UI 面 → 需要的事实 → 今天从哪来

| UI 面（RPC） | 需要的事实 | 今天的数据源 | 性质 |
|---|---|---|---|
| 侧栏列表 / 未读 / 投递失败（`rooms.list`、`unreadByRoom`） | 房间清单 + 读到哪 + 有没有没送到的 | `entities` 投影 + `entity_read` + `deliveries` | 状态 |
| 聊天时间线（`chat.history`） | 谁在什么时候说了什么（含工具调用与结果、通知） | `entity_items` | 内容 |
| 消息回执 / 送达 chips | 这条消息发给谁、送到没 | `deliveries` | 状态 |
| 轮次尾注（耗时 / tokens / 步数） | 这一轮用了多少 | `turns` | 状态 |
| 提问卡（`asks.list`） | 问了什么、答没答、谁撤回的 | **`ask.*` 事件折叠** | 状态（但现在存成了事件流） |
| 日志栏（`journal.list`） | 这个领域记过哪几条 | **`journal` 事件** | 内容（现在存成事件） |
| 账本（`units.list/get`、`unit_history`） | 有哪些需求、状态、改过什么 | `task_units` + **`task.unit.*` 事件** | 状态 + 历史 |
| 工作流页（`flow.*`） | 跑到哪一步、卡在哪、每步结论 | `flow_runs` / `flow_step_runs` / spec 文件 | 状态 |
| 用量看板（`usage.summary`） | 每天 / 每 bot 花了多少 | `turns` 聚合 | 状态 |
| 产物（`units.artifacts`） | 产出了哪些文件 / 链接 | `artifacts` | 内容 |
| 迁移页（`migrate.state`） | 库版本跑到哪 | `schema_migrations` | 状态 |
| 作业面板（`jobs.list`） | 哪些后台进程在跑 | `jobs` + 进程 | 状态 |
| ~~请求检视（`chat.requests`）~~ | ~~每次请求实际发了什么~~ | **已删**（2026-12-11，见 §6）→ 改走 OTel | 调试 → 不落业务库 |
| **上下文树** | 这一轮上下文怎么拼的 | **jsonl 的 transcript** | **调试** |

## 3. 结论：最小存储集

**内容表（append-only，删了页面就坏）**

- `entity_items` —— 房间消息（人话 / bot 结论 / 工具调用与结果 / 通知）
- `journal_entries` —— 领域日志（**从事件折出来没有任何收益**：它就是一张 append-only 列表）
- `artifacts` —— 产物

**状态表（可 UPDATE，读一次就是答案）**

- 领域：`entities` / `bots` / `tasks` / `projects` / `flow_runs` / `flow_step_runs`
- 会话：`turns`（`ended_at IS NULL` = 没跑完）/ `deliveries` / `entity_read`
- 界面：`drafts` / `asks`（**建议从事件流改回状态表**）/ `job 表`
- 账本：`task_units`（`unit_history` = 从状态表 + 一个「变更记录」子表读，不必是事件流）

**不落业务库（运行时内存 → 调试走 otel）**

- `turn.start` / `step` / `tool.start` / `request` / 每步 `usage` / token 级事件
- thinking（reasoning）：只属于「模型这一步想了什么」，页面不展示 → 内存 + otel，不落库

**文件（不是「事件」也不是「状态」，是内容实体）**

- 附件原文（`blobs/`）、超阈值工具输出（`runs/tool/`）、spec 定义（`flow/specs/`）
- bot 的上下文文件（`sessions/*.jsonl`）：**bot 记忆的唯一真源**（thinking 只在这里），既不进 UI、也不算事件流

## 4. 与今天的差距（要做的事的候选）

1. **`asks` 从事件流改回状态表**：今天 `asks.list` 折 `ask.*` 事件；页面要的只是「当前状态」。u233 当年合进事件流的理由是「少一张表」—— 在「不重放」的口径下这条理由不成立。
2. **`journal` 从事件流改回表**：`journalOf` 现在读 `events`；它本质是 append-only 列表（内容），放事件流里只是借了张表。
3. **`task.unit.*` 事件只留「变更记录」**：账本状态在 `task_units`，历史在 `unit_history` —— 两者都不需要「可回放」。
4. **`events` 表退成审计（或删）**：上面三件都搬走之后，剩下的 `delivery.failed/cancelled` 也可以直接在 `deliveries` 上表达（它本来就是状态机），`events` 只剩审计用途 —— 要不要留，取决于「要不要给每个领域留一条不可改的审计线」。
5. ~~`chat.requests` / 上下文树搬到 otel~~ —— **已落地（2026-12-11）**：`request` 记录移出会话日志、`chat.requests` RPC 与「请求构成」面板删除，执行链改从 span 读（见 §6）。
<!-- numbers-ok: 2026-12-11 du 的目录体积，量级参考 -->
6. **保留策略**：`log/`（543 MB）、`runs/tool`（215 MB）、`blobs`（159 MB）都要有保留期与 GC。

## 5. 不做 / 想清楚再动的

- **不追求「事件可回放」**：不为任何 `*.start` / `*.end` 配成对的事件，页面要看过程就存**单条终态 + startedAt**。
<!-- numbers-ok: 2026-12-11 抽 4 个会话文件实测（self 条目 / reasoning 字数） -->
- **不把 jsonl 当缓存删掉**：thinking 只存在那里（实测 4 个会话里 40% 的 self 条目带 reasoning，单文件 12 万~57 万字）。
- **不把 `entity_items` 拆成事件流**：它今天已经是「内容表」的形状（append + seq + scope），拆了只会更复杂。

## 6. 落地进度

| 日期 | 做了什么 | 落地 |
|---|---|---|
| 2026-12-11 | `asks` 从事件流改回状态表（本文 §4 第 1 条） | PR #876 / 迁移 090 |
| 2026-12-11 | `request` 记录移出会话日志（§4 第 5 条）：`pruneFullText` 每次请求整份读的卡顿根因一起删掉；`chat.requests` RPC 与「请求构成」面板下线，执行链改从 span 读 | `20713dbe` / `19f79eae` / `2fc9c005` |

**仍然留着的「调试数据落在业务存储」**（下一步候选）：

- `~/.diy2/log/request`（61 MB）：模型原始请求体的旁路（u49），**默认开启、无上限** —— 与这次止血同源，只是它本来就在 `log/` 下。
- `~/.diy2/log/profile`（535 MB / 1406 份）：卡顿 profile，无保留期。
- `~/.diy2/migration/run`（3.7 GB）：迁移前自动备份，已有 `KEEP_BACKUPS = 3`（u241），但每批含整份 sessions 拷贝 —— 旧批次里那两份各 1.7 GB 是「会话瘦身前」的快照。
