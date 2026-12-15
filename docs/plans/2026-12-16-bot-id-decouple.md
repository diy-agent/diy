# Bot ID 脱钩：bots.id 与 Task / Project ID 解耦（分析 + 迁移方案）

> 状态：**候选**（三条已定 —— 见 §7；迁移 114 `bot-id-decouple` + 代码已落，分支 73-bot-id-decouple）。
> 出处：账本 #11（批 4）。盘点基准 = `~/.diy2/diy2.db` 的 `sqlite3 .backup` 只读快照
> （2026-12-16 00:24，库版本 113 条迁移全就位）。
> 前情：`docs/plans/2026-12-10-bot-id-migration.md` —— 079 把 `bots.id` 改成了领域 id（B 形态：
> 共享主键）。这一篇是**反向**：把 bot 自己的 id 独立出来。

<!-- numbers-ok: 一次性盘点 —— 2026-12-16 对 ~/.diy2/diy2.db 的 .backup 副本逐表查询所得，动手前现查 -->

## 0. 一句话

今天 `bots.id` **就是** `tasks.id` / `projects.id`（079 的 B 形态：一个领域一个 bot、主键同值）。
脱钩 = 给每个 bot 一个自己的 id（裸 UUIDv7），`bots` 行上加回 `domain_id` 指向所属领域；
活状态（投递 / 轮次 / bot 上下文 / 会话文件）的 bot 引用跟着换，历史 JSON 按用户选的深度处理。

## 1. 现状盘点（快照上查的）

### 1.1 bots 表

| 类别 | 行数 | id 形态 | 与领域的关系 |
|---|---|---|---|
| task bot（活） | 106 | = 对应 `tasks.id`（`task-mw…` / `task:t-001` / uuidv7） | 106/106 与 tasks 全等 |
| project bot（活） | 7 | = 对应 `projects.id`（`proj:diy` / `project-…` / uuidv7） | 7/7 与 projects 全等 |
| global bot | 1 | `bot-global` | 无领域行（天然独立） |
| task bot（软删） | 3 | uuidv7（`01a22f63-…` 等，deleted_at 同刻） | 领域行已不在 tasks 里；id 已是独立的 |
| 合计 | 117 | | |

### 1.2 引用面（逐列数 distinct 值）

「bot 自己」的列（脱钩后都要换新 id）：

| 位置 | distinct 值 | 备注 |
|---|---|---|
| `bots.id` | 117 | 主表 |
| `deliveries.bot_id` | 108 | 101 task + 1 project + 6 孤儿（`bot-<短名>` 旧式） |
| `turns.bot_id` | 70 | 67 task + 1 project + 2 孤儿 |
| `bot_messages.bot_id` | 104 | 101 task + 3 下划线旧名（`proj_diy` / `proj_cops` / `task_t-001`） |
| `bot_messages.from_bot_id` | 46 | 全在 bots 里（45 task + 1 project） |
| `bot_session_state.bot_id` | 104 | 同上 3 个下划线旧名 |
| 会话文件 `~/.diy2/sessions/<botId>.jsonl` | 80 个文件 | 77 个名 = `bots.id`；3 个下划线旧名 |

「领域（chat）」的列（**不动**，键是 domain id）：`entity_items.entity_id`（104）、
`deliveries.entity_id`（105，含 1 个 flow 残留 `fl-01a25454`）、`turns.entity_id`（79）、
`entity_read.entity_id`（96）、`artifacts.entity_id`（58）、`asks.entity_id`（78）、
`task_units.task_id`（78）、`task_batches.task_id`（21）、`journal.bot_id`（84）。

> ⚠️ `journal.bot_id` 列名叫 bot 但**键是领域 id**（写读都传 chatId，见
> `appendJournal(chatId)` / `journalOf(chatId)`）—— 脱钩**不换它**；名字误导另议。

### 1.3 entity_items JSON 里的 bot 引用（历史 + 活）

| 键路径 | 文本值出现次数 | 说明 |
|---|---|---|
| `$.author.id` | 121449 | 消息作者：`human:*` / `system:*` / 领域 bot id（旧式 `bot-xxx` 与 uuid 混杂） |
| `$.source.botId` | 67678 | 系统投递来源（`timeline-log` 读它） |
| `$.data.botId` | 256 | 机器事件 / 账本事件上的 bot |
| `$.origin.botId` / `$.data.result.owner` / `*.args.owner` | 数百 | 工具调用参数 / 结果里回显的 id（历史原话的一部分） |

distinct 值：`author.id` 78 个（其中 65 task + 1 project 在 bots 里，其余是 `human:*` / `system:*` / `workflow` / 10 个旧式 `bot-xxx` 孤儿）；`data.botId` 41 个（混杂 `task-*` / `bot-*` / uuid）。

### 1.4 代码侧的「botId = chatId」假设（要改的断点）

| 位置 | 现在 | 脱钩后 |
|---|---|---|
| `entity-runtime/src/db.ts` `readBots()` | `domainId: row.id` | 读 `bots.domain_id` |
| 同上 `readMembers()` | `out[row.id] = row.id` | `SELECT id, domain_id` → `out[domain_id] = id` |
| 同上 `ensureBot(type, domainId)` | `const botId = domainId`；`INSERT ... VALUES (botId,...)` | 先按 `domain_id` 找活的；没有就 `bot-<uuid7>` 新 id + 写 `domain_id`；软删复活也按 `domain_id` 找 |
| 同上 `removeJournalsOfChat(chatId)` | `SELECT id FROM bots WHERE id = ?`（chatId） | `WHERE domain_id = ?` |
| 同上 `deleteChat` / bot 状态读写 | `DELETE/UPDATE bots ... WHERE id = chatId` | `WHERE domain_id = ?` |
| 同上 `readEntity(id)` | 还查 `bots WHERE id = ?` | 去掉 bot 分支（bot id 不再是实体 id） |
| `db.ts` 会话文件别名 / 迁移辅助 | 多处按 `id = chatId` 找 bot | 全改 `domain_id` |
| `apps/diy2/server/app.ts` `membersOf` / `bots` Map / `chatOf(botId)` | 有些地方拿 botId 当 chatId 用 | 用 `rows.find(b => b.id)` / `domainId` 反查 |
| 测试夹具（`ensureBot` 24 处、`botId:` 字面量 ~276 处） | 普遍把 `botId` 写成 chat id | 用 `ensureBot` 返回值；涉及快照的逐个改 |

`BotRuntime` 的 `spec.chatId` 与 `spec.botId` 已经是两个字段；协议 `Chat.botId` 也是单值 ——
**运行时层不用重设计**，是存储层把两者拆开。

## 2. 为什么脱钩

1. **一房只能有一个 bot**：`bots.id = chat.id` 让「同一房间多个 bot」（会议 / 多 bot 群聊）
   在数据模型上不可能 —— 两行撞主键。
2. **生命周期绑死**：任务/项目行没了 bot 行就没地方挂；bot 的 id 对别的领域类型不可读（
   `bot-global` 与 3 条软删行已经是「不守规矩」的特例）。
3. **id 语义混淆**：同一条 `entity_id` 既指领域、又指 bot，代码里到处要猜「这个 id 是哪个意思」
   （`journal.bot_id` 存的是领域 id 就是混淆的产物）。

## 3. 目标形态

```sql
CREATE TABLE bots (
    id               TEXT PRIMARY KEY,   -- 新：bot-<uuid7>（bot-global 保留）
    type             TEXT NOT NULL,      -- 领域类型（task / project / global）
    domain_id        TEXT,               -- 新：所属领域 id（global = NULL）；= 老的 bots.id
    model_key        TEXT,
    deleted_at       INTEGER,
    color            TEXT,
    instructions     TEXT,
    reasoning_effort TEXT,
    state            TEXT NOT NULL DEFAULT 'active' ...
);
CREATE UNIQUE INDEX bots_domain ON bots(domain_id) WHERE domain_id IS NOT NULL; -- 现阶段一房一 bot 的硬约束（将来多 bot 时删）
```

- **新 id 规则**（用户 2026-12-16 定）：**裸 UUIDv7**（与 `entity-runtime/src/id.ts::newEntityId` 同形，无前缀）。
  迁移包零依赖，114 里用 `node:crypto` 内联生成同形 v7。
- `BotRow.domainId` 从列来；`listBots()` / `botIdentitiesOf()` / `Bot.homeChatId` 形状不变。
- 历史引用（旧 id = 领域 id）与 `bots.domain_id` 天然同值 —— 不另建别名表。

## 4. 迁移 114（`bot-id-decouple`，名字待定）步骤

写前：`VACUUM INTO` 备份库 + 整盘备份 `~/.diy2/sessions`（沿用 079 的规矩）。

1. **建映射**：读 `bots` 行；`bot-global` 与已独立的软删行进「不动」集合；其余按 `(domain_id → bot-<uuid7>)` 生成映射（旧 id 就是新列 `domain_id` 的值）。
2. **重写活状态列**：`deliveries.bot_id`、`turns.bot_id`、`bot_messages.bot_id` / `from_bot_id`、`bot_session_state.bot_id`（`UPDATE ... WHERE col = old`）；主键撞车检查（`deliveries` / `turns` 的 PK 含 bot_id；面向 `c59` 那批 4 个旧 id 不做映射）。
3. **重建 bots 表**：加 `domain_id` 列（回填 = 旧 id）、`id` 换新 id、建唯一索引。
4. **entity_items 历史引用**（用户 2026-12-16 定：**全量重写**，079 的做法）：
   - 逐行 JSON 解析，只换**协议里含义就是 bot id 的结构化字段**：`author.id`（role=bot）/
     `source.botId`（kind bot|job）/ `target.members[]` / `data.botId` / `origin.botId`。
   - ⚠️ **不能学 079 用正则扫全文**：这一回的旧 id 就是任务/项目 id（`task-mwh80b5n`、`proj:diy`），
     正文里提到任务号是正常内容 —— 盲换会把历史消息改坏。工具参数 / 结果里回显的旧 id 也不动（原话）。
   - 换不掉的孤儿旧式 id（`bot-<短名>` 等）原样保留并计数。
5. **会话文件改名**：`sessions/<old>.jsonl` → `<new>.jsonl`（`rt.sessionStorage.renameBotId`，079 用过同一接口）；撞名先备份再合并（保留丢的那份的 `.bak`）。正文不改（079 的纪律）。
6. **自检改写**（`verify-migrations.ts`）：
   - 「每个 task/project 都有一行同 id 的 bots」→ 「每个 task/project 恰有一行 `domain_id` 指它的活 bot」；
   - 「bots.id 与领域同值」这条相反地要**禁止**（新 bots.id 不许出现在 tasks/projects 里）；
   - 悬空：`deliveries.bot_id` / `turns.bot_id` / `bot_messages.bot_id` / `bot_session_state.bot_id` 不认识的 id 计数（允许历史孤儿，纳入告警基线；新增不许有）。

## 5. 代码改造面（同一批）

- **迁移包**：`114-bot-id-decouple.ts` + `types.ts` 需要新运行时能力的话补（`sessionStorage.renameBotId` 已有）。
- **entity-runtime/db.ts**：§1.4 表里六处 + `createSchema`／`bots` 建表语句、`ensureBot` 新 id 生成、`readBots` / `readMembers` / `removeJournalsOfChat` / `deleteChat` / bot 状态读写、`readEntity`。
- **apps/diy2**：`app.ts`（`membersOf` / `chatOf(botId)` / `bots` Map key 对齐 —— 已按 chatId 建 key 的地方要确认取的是 `row.domainId`）；`sample-chats` / `bot-identities`（用 `row.domainId`）。
- **测试**：entity-runtime / diy2 / entity-chat 里把 `botId: <chatId>` 当约定的夹具改成 `ensureBot()` 的返回值；`migration.test.ts` 加 114 的正反用例（含「两个 bot 不可能同 domain_id」「新 id 不撞领域 id」）。
- **UI**：`Chat.botId` 形状不变，地址 `/chat/<chatId>` 不变 —— 预计零改；点开 @ 仍按名字。

## 6. 验收判据 & 回滚（生产副本上跑）

- 行数：`tasks` / `projects` / `entity_items` / `journal` 不动；`bots` 行数不变（117）；`bot-<uuid7>` 唯一且不在 tasks/projects 里。
- 活状态：`deliveries` / `turns` 行数不变，`bot_id` 全部命中新 `bots.id`（历史孤儿除外，数得清）。
- 会话：抽查几个房间打开，上下文里读得到历史（按新 bot id 找到改名后的 `sessions/<botId>.jsonl`，表里的 `bot_messages` 行也在）。
- 启动：`/api/migrate/state` = ready、装配成功、`verify-migrations` error = 0；新建任务 → `ensureBot` 生成 `bot-<uuid7>`；删任务 → bot 行随之删；重启幂等。
- 回滚：迁移前 `VACUUM INTO` 备份 + `sessions` 目录备份；迁移在事务里，失败即回滚；文件改名放最后一步。

## 7. 用户已定（2026-12-16）

1. **新 bot id 形状**：**裸 uuidv7**（无前缀）。
2. **历史引用深度**：**全量重写**（079 的做法；items 结构化字段一并换，换不掉的孤儿留着并报告）。
3. **特殊行**：**全部换新 id**（`bot-global` 与 3 条软删孤儿也换）。

实现注意：077 的只读 `detail` 在 114 之后会重新看到 `domain_id` 列而去查已删的 `entities` 表 ——
已给它加 `!rt.hasTable('entities')` 守卫；因为只动 detail 不动 up，114 里顺手把已记账库上 077 的
checksum 对齐（避免「跑过之后被改过」假警）。

## 8. 实测（生产库副本，2026-12-16 07:31）

<!-- numbers-ok: 一次性演练 —— 对 ~/.diy2/diy2.db 的 sqlite3 .backup 副本 + sessions 拷贝跑 114 所得 -->
- 迁移：117 个 bot 全换新 id（0 个非 UUIDv7、旧 id 0 残留；global 的 domain_id 为 NULL）；
  重写投递 4201 行 / 轮次 2089 行 / from_bot_id 710 行 / entity_items 74281 行；会话文件改名 80 个（80/80 命中新 id，旧名 0 残留）；耗时 27.7s。
- 校验：`missingMigrations` 空、`verifyDatabase` findings 空；`deliveries/turns/bot_messages/bot_session_state` 的「不认识的 bot id」数量前后一致（都是历史孤儿，没有新增）；`checksumDrift` 里**没有** `bot-identity`（077 的 detail 修正已在 114 里对齐记账指纹）。
