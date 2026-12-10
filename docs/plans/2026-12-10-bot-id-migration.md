# bot id 迁移到领域 id（B 形态）—— 引用面清点与做法

> 状态：**定稿** —— 用户 2026-12-10 裁「走 B」+「**全量重写**」；迁移已落（079 `bot-parent`），生产副本验过
>
> 用户 2026-12-10 裁：**走 B**（`bots.id` = 领域 id，共享主键）。业界对照见 `2026-12-10-session-model-and-domain-bot.md` §0 与 u238 的 plan。

## 0. 为什么是 B（一句话）

被 items / events / deliveries / 会话文件 / UI 引用的那个 id **本来就是领域 id**；
B 是把 `bots.id` 改成那个已经在用的 id（引用一处都不用动），A 则是再造一列 `bot_id` ——
又多一份要同步的真源（正是 `room_members` 那类 bug 的来源）。

## 1. 引用面清点（生产 `~/.diy2/diy2.db` 的 `VACUUM INTO` 副本上查的）

| 位置 | 性质 | 处理 |
|---|---|---|
| `bots.id` 形状 | 绝大多数本来就是 `bot-<domain_id>`，只有个位数是旧遗留 | 换名机械 |
| `entities` 里的 bot 行 | 一行一个 bot | 与领域身份行合并 |
| `deliveries.bot_id` | **活状态** | 重写 |
| `flow_runs.bots`（JSON 映射） | **活状态** | 重写 |
| 会话文件 `bot-*.jsonl` | **活状态**（文件名是引用） | 改名 |
| `events.data` 里的 `botId` / `request.owner` | 历史 | 重写 |
| `entity_items.item` 里的 `author.id` / `source.botId` | 历史，量最大 | 重写 |
| `events.actor` / `subject` | 一行都没有挂 bot id（事件全挂在领域上） | 不动 |

## 2. 改法：**全量重写**（用户 2026-12-10 裁）

不用别名表，历史里的 bot id 也一并换成新 id：

- 重写口径：一条正则扫 `bot-<uuid>` 形态的文本，**命中映射表才换** —— 不是盲目字符串替换，
  正文里偶然出现的「bot-」字样不动
- 覆盖：`entity_items.item`、`events.data`、`deliveries.bot_id`、`flow_runs.bots`
- **换不掉的**：个别历史引用里是**短格式老 id**（`bot-mwh80b5n` 这种），它们在 `bots` 表里
  没有对应行（那批 bot 早没了），没有映射目标 —— 保留原样，并在验证报告里点出来
- 会话 `.jsonl` 只**改名**、正文不改：文件名是引用（按 botId 索引），正文里的老 id 是当年的原话

## 3. 迁移 079 步骤（已落，见 PR）

1. 建 `bot_alias(old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL, at INTEGER)`，回填 82 条机械映射（`bot-<domain_id>` → `<domain_id>`），1 条旧遗留单独人工确认。
2. `bots` 重建：`id` 改成领域 id（`REFERENCES entities(id)` 仍在）、`domain_type` → `type`、**删 `domain_id`**。
3. `entities`：把 type=bot 的行与新领域行**合并**（同 id 一行）；`type` 口径取领域类型（`task` / `project` / `workflow`），bot-ness 由「在 bots 表里有一行」表达。
4. 活状态重写：`deliveries.bot_id`、`flow_runs.bots`、`jobs`（若存在）。
5. 会话文件改名 `bot-<old>.jsonl` → `<new>.jsonl`，**先整盘备份**；读端遇到老文件名走别名找。
6. ~~`tasks` / `projects` 父指针改指 `bots`~~ —— **没做**（SQLite 的 DROP TABLE 父表会按级联立刻清子表，而迁移在事务里关不掉外键；同值已成立，收益为零，第一次跑就把任务表整表清空，生产副本抓到的）。
7. 自检规则改写：`bot-without-identity` 这条不再有意义，换成「每个 bots 行都能在同 id 的领域行里找到自己」+「别名表双向自洽」。

## 4. 判据（生产副本上跑过，全绿）

- 行数：`entity_items` / `events` / `tasks` / `projects` **一字不动**；`bots` 行数不变；`entities` 收缩成「一个领域一行」
- 双向对得上：每个 task / project 都有一行同 id 的 bots；每个 bots 行都有同 id 的 `entities` 行
- 悬空 0（`verify-migrations` 的 error 为 0）
- 起服务：`/api/migrate/state` = ready、`/` 200、装配 1s 内
- 行为：新建任务 → bot 行 + 身份行；删任务 → bots / entities / 领域行一起走；重启幂等
- 会话：抽几个 bot 打开房间，上下文里能读到历史（按新 id 找得到改名后的文件）

## 5. 回滚

- 迁移前 `VACUUM INTO` 备份（生产库几百 MB，秒级）+ `~/.diy2/sessions` 目录整体备份
- 迁移本身在事务里；失败即回滚到迁移前的库
- 会话文件改名放到最后一步：前面都过了才改，改完再起服务验证
