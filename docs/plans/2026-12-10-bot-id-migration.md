# bot id 迁移到领域 id（B 形态）—— 引用面清点与做法

> 状态：候选 —— 等用户点头后执行（**不可逆**，执行前先在 `VACUUM INTO` 副本上跑差异报告）
>
> 用户 2026-12-10 裁：**走 B**（`bots.id` = 领域 id，共享主键）。业界对照见 `2026-12-10-session-model-and-domain-bot.md` §0 与 u238 的 plan。

## 0. 为什么是 B（一句话）

被 items / events / deliveries / 会话文件 / UI 引用的那个 id **本来就是领域 id**；
B 是把 `bots.id` 改成那个已经在用的 id（引用一处都不用动），A 则是再造一列 `bot_id` ——
又多一份要同步的真源（正是 `room_members` 那类 bug 的来源）。

## 1. 引用面清点（2026-12-10 对生产 `~/.diy2/diy2.db` 实测）

| 位置 | 量 | 性质 |
|---|---|---|
| `bots.id` 形状 | 83 个，**82 个恰好已是 `bot-<domain_id>`**，1 个旧遗留 | 改法机械 |
| `entities` type=bot | 128 行（219 行里） | 迁移后与领域身份行合并 |
| `deliveries.bot_id` | 3414 行（含 8 个状态） | **活状态**，必须重写 |
| `flow_runs.bots`（JSON 映射） | 12 行 | **活状态**，必须重写 |
| 会话文件 | 69 个 `bot-*.jsonl` | **活状态**，必须改名 |
| `events.data['botId']`（delivery.*） | 3611 处 | 历史，**不重写** |
| `events.data['request.owner']`（ask.asked） | 477 处 | 历史 + 未结提问要能解析 |
| `entity_items.item` 里 `author.id` | **88195 处** | 历史，**不重写** |
| `entity_items.item` 里 `source.botId` | 38060 处 | 历史，不重写 |
| `entity_items.item` 里 `target.members[]` / `data.botId` 等 | 约 2000 处 | 历史，不重写 |
| `events.actor` / `subject` | **0** 行是 bot id（都挂在领域上）| 不用动 |

**决定性事实**：绝大部分 bot id 出现在 `entity_items` 的 JSON 里（95k 行、约 13 万处）。
把这些也改掉＝重写整份历史（append-only 的日志被改写），风险大、收益只是「历史里看到的 id 统一」。

## 2. 两条改法

| | 全量重写历史 | **活状态重写 + 别名（推荐）** |
|---|---|---|
| 改什么 | items / events 里每一处 bot id 字符串替换 | 只改 `bots` / `deliveries` / `flow_runs.bots` / 会话文件名 / `entities` |
| 历史里的 id | 变成新 id | 保留当年那个 id（不改写日志） |
| 解析 | 不需要别名 | `bot_alias(old → new)` 83 行，只写一次、只读 |
| 风险 | 95k 行 JSON + 13 万处替换，误改正文里的同形字符串（实测 `task.unit.updated.fields.parent`、提问选项里就有「bot-」字样） | 小：活状态的量都在千级 |

**推荐后者**：日志是 append-only 的事实，**当年的 id 就是当年的事实**；要解析老 id 时查一次别名表（一个函数，两处调用点）。

## 3. 迁移 078 步骤（每步可单独验证）

1. 建 `bot_alias(old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, at INTEGER)`，回填 82 条机械映射（`bot-<domain_id>` → `<domain_id>`），1 条旧遗留单独人工确认。
2. `bots` 重建：`id` 改成领域 id（`REFERENCES entities(id)` 仍在）、`domain_type` → `type`、**删 `domain_id`**。
3. `entities`：把 type=bot 的行与新领域行**合并**（同 id 一行）；`type` 口径取领域类型（`task` / `project` / `workflow`），bot-ness 由「在 bots 表里有一行」表达。
4. 活状态重写：`deliveries.bot_id`、`flow_runs.bots`、`jobs`（若存在）。
5. 会话文件改名 `bot-<old>.jsonl` → `<new>.jsonl`，**先整盘备份**；读端遇到老文件名走别名找。
6. `tasks` / `projects`：父指针改成 `REFERENCES bots(id)`（同值，SQLite 需整表重建）。
7. 自检规则改写：`bot-without-identity` 这条不再有意义，换成「每个 bots 行都能在同 id 的领域行里找到自己」+「别名表双向自洽」。

## 4. 判据（生产副本上跑两遍，0 差异才算过）

- 行数：`entity_items` / `events` / `tasks` / `projects` **一字不动**；`bots` 仍 83；`entities` 从 219 → 领域行数（与 bots 合并）
- 双向对得上：每个 task / project 都有一行同 id 的 bots；每个 bots 行都有同 id 的 `entities` 行
- 悬空 0（`verify-migrations` 的 error 为 0）
- 起服务：`/api/migrate/state` = ready、`/` 200、装配 1s 内
- 行为：新建任务 → bot 行 + 身份行；删任务 → bots / entities / 领域行一起走；重启幂等
- 会话：随机抽 3 个 bot，打开房间后上下文里能读到历史（老文件名通过别名找到）

## 5. 回滚

- 迁移前 `VACUUM INTO` 备份（生产库 300 MB，秒级）+ `~/.diy2/sessions` 目录整体备份
- 迁移本身在事务里；失败即回滚到迁移前的库
- 会话文件改名放到最后一步：前面都过了才改，改完再起服务验证
