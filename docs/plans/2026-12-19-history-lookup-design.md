# 历史还原 / 查找方案设计（2026-12-19，任务 #133）

> 状态：**草稿**（分支 `133-history-lookup`，未合 main；验收定稿后才有资格进 main / 索引）
> 起因：用户 2026-12-19 —— 「以前 jsonl 时 bot 可以 rg/grep 自己翻，现在接口零碎、没有过滤条件、没有分页、token 大、截断后难定位；设计如何用更少步骤、更高效率找到分散各处的历史，并给 bot 分级（先找什么、再找什么、接口怎么用）」。

## 1. 问题（今天的实测证据，2026-12-19）

- 全天去重后 **3362** 个工具调用；其中找历史 / 查别的会话 **199** 次（6 个 bot）：
  bash `sqlite3` 直读 82、`api.db.query` 37、`chat.sessionHistory` 34、`chat.history` 30、`chat.list` 6、`chat.sessions` 1；**66 次指向别的房间**，**31 次报错**（`no such column: text/content`、`near "left": syntax error`、参数传 `chatId` 而接口要 `id` 的 ZodError…）。
- 最重样本：#141 room `01a28cd6` turn 1 用 34 次跨查询（整轮 93 工具 / 1045 s / $0.069 / 7.6M input tok）；#127 turn 39 查 #100 用 16 次（24 工具 / 390 s / $0.066）；#100 turn 221 用 14 次。
- 现有口各自的短板：
  - `chat.sessionHistory`（`db.ts::searchBotMessages`）：只回 `snippet` **240 字**、`limit` 默认 20 封顶 100、**无游标**（只靠 seq/turn 区间）；`q` 是 LIKE 打在 **`message` 原始 JSON** 上（搜 `user` / `tool` 会命中所有消息；含引号 / 换行的原文搜不到）；给不了全文（`chars` 只给长度）。
  - `chat.history`：只要 `id` + `limit`（缺省 400、`≤0` 全量）；没有类型 / 时间 / 作者 / 轮次过滤；大房间一次 5–20 MB（#100 有 14,373 条 / 20.3 MB JSON，其中 tool 14.7 MB）；tool 结果裁到 120 字。
  - `api.db.query`：万能但 bot 不熟 schema（`chat_entries.item` 是嵌套 JSON，没有 `text` 列），写得错一次就浪费一步；单次默认 200 行 / 封顶 1000 行 / **64 KB**。
- 数据散在：`agent_session_messages`（bot 模型侧会话，含 retired 行）、`chat_entries`（房间时间线：chat/notice/tool/reasoning）、`work_journal` / `work_requirements` / `work_batches` / `work_artifacts`、`agent_turns` / `agent_turn_requests`、tool 输出（`runs/tool/…`、`/api/tool-output?call=`）、内容仓 `content/{blobs,requests}`、trace、git / worktree。

## 2. 目标 / 非目标 / 验收判据

- **目标**：压缩找回与「查别的会话」**两步先定目录、一页定位、一次取原文**；任何截断都能接着读；bot 知道先查什么后查什么。
- **非目标**：不做向量 / 语义检索（不做 embedding，保持本地可复现）；不改正文不外送的红线。
- **判据**（拿今天那两个样本回归）：
  1. `history.overview` 一次给全「轮列表 + 每轮一句话 + 坐标 + 成本」；压缩恢复一轮 ≤ 6 个工具调用、能定位任意被折叠轮。
  2. `history.search` 单页默认 20 行 × ≤200 字（~4 KB），带 `nextCursor`；翻页不丢不重（按 seq 游标，不按 offset）。
  3. `history.get` 拿单条原文（≤16 KB）或 `offset/maxChars` 切片；返回值必带 `totalChars` + `nextOffset`（截断永远可接续）。
  4. 同类问题调用次数：从今天的 34 / 16 次降到 **≤5 次**（overview → search → get）。
  5. 搜索命中**不是** JSON 字段误中（搜 `user` 不再命中 role），中文子串可搜。

## 3. 方案总览：一个 `history` 域，三个原语 + 兼容

不改「bot 只能 `run_code` 调 `api.*`」的现状（不新增 chat-tool）；在 protocol 加 `history` 域，`apiHelp('history')` 给用法。

### 3.1 `history.overview` —— 目录（先看这里）

```
input: {
  id: 房间 id（必填）,
  turnFrom?, turnTo?,       // 轮范围（含）
  beforeTurn?, limit?,      // 默认 20 轮，上限 100；新→旧取目录用 beforeTurn 游标
  includeEmpty?             // 缺省跳过空轮
}
output: {
  totalTurns,
  turns: [{
    turn, turnId, startedAt, endedAt,
    cost?, tokensIn?, tokensOut?, steps?,
    user: 一行（人这轮说了什么，≤200 字）,
    reply: 一行（最终回复首段，≤200 字）,
    tools: [{ name, count, errors }],
    errors: count,
    compacted?: 'before' | 'after' | 'boundary',   // 这轮碰没碰压缩
    sessionSeq?: [from, to], entrySeq?: [from, to]  // 下一步 search/get 的坐标
  }],
  nextBeforeTurn: number | null
}
```

来源：`chat_entries`（user 条目、最终 chat、tool 计数）+ `agent_turns`（成本、步数）。一次调用让 bot 知道「都干过什么、哪轮、去哪取」。

### 3.2 `history.search` —— 定位（带过滤 + 游标分页）

```
input: {
  scope: 'timeline' | 'session' | 'journal',     // 缺省 timeline；session = 该 bot 的模型侧会话（含 retired）
  id: 房间 id（journal 可选；跨房间见下）,
  botId?,                                        // scope=session 且一房多 bot 时
  q?,                                            // 在**抽取后的纯文本**上匹配（不碰 JSON 结构）；空格 = AND，引号 = 短语
  kinds?: ('chat'|'notice'|'tool'|'reasoning'|'error'|'user'|'assistant')[],
  author?: 'human'|'bot'|'system',
  tool?: string,                                 // 只找某工具（如 read_image / bash）
  turnFrom?, turnTo?, atFrom?, atTo?,
  retired?: 'include' | 'only' | 'exclude',      // scope=session，缺省 include
  beforeSeq?, afterSeq?,                         // 游标（按 seq，不用 offset）
  order?: 'asc' | 'desc',
  limit?: 20,                                     // 上限 50
  snippetChars?: 200                              // 上限 400；0 = 不回头看片段
}
output: {
  rows: [{ scope, chatId, botId?, seq, at, turn,
           kind, role?, author?, toolName?,
           snippet: string, chars: number, retired?: boolean }],
  nextCursor: { beforeSeq? afterSeq? } | null,
  hasMore: boolean,
  searchedThrough?: number   // 回填/索引进度提示（见 §5）
}
```

- 跨房间：默认限一个 `id`；需要时 `id` 可省 + `chatIds: string[]`（≤5 个，由 `chat.list` 先选）；不做无界全局扫。
- 绝不返回全文：只给 ≤`snippetChars` 片段 + `chars`（全长） + 坐标；下一步 `history.get`。
- `scope=journal` 就是 `journal.list` 的过滤版（省得 bot 再拼 SQL）。

### 3.3 `history.get` —— 取原文（大内容分片，不断链）

```
input: {
  scope: 'timeline' | 'session' | 'tool-output' | 'request',
  id: 房间 id, seq: 条目 seq（session 加 botId?）,
  ref?: string,            // tool 输出的 output.ref（source='tool-output' 时）
  offset?: 0,              // 字符偏移
  maxChars?: 4000,         // 默认 4k，上限 16k
  format?: 'text' | 'json' // 默认 text（给人读的拼装版）；json 给结构化条目
}
output: {
  seq, at, turn, kind, role?, author?, toolName?,
  totalChars,
  offset, text, nextOffset: number | null,   // null = 读到底；截断不是死路
  ref?: { kind: 'tool-output' | 'attachment' | 'request', id }
}
```

- tool 条目：`history.get`（scope=timeline）给「工具名 + 参数摘要 + 输出前 N 字 + output.ref」；输出全文走 `scope='tool-output', ref` 切片。
- session 的 `retired: true` 行同样可取（这就是压缩找回的「原文」）。
- `request` scope 留给正文仓 manifest → 请求原始段（已有一切在 content store，这层只暴露坐标）。

### 3.4 兼容与收窄

- `chat.sessionHistory` 保留为 `history.search({scope:'session'})` 的薄壳（旧返回形状 + 新的 `nextCursor/hasMore`）；压缩提示文案改成新三步。
- `chat.history` 保留（前端要用），但文档 / prompt 里不再推荐 bot 全量拉；默认 400 与 120 字裁切不动。
- `api.db.query` 继续留作兜底（只读 SQL 护栏不变），不在主推荐路径。

## 4. 数据分级：bot 先找什么、再找什么

| 层 | 是什么 | 为什么先/后 | 接口与用法 | 典型问题 |
|---|---|---|---|---|
| **T0 账本/上下文** | 已注入的 `vars`（batches / requirements / journal 最近 24 条 / self） | 零调用，结论、决策、验收状态都在这里 | `requirements.list/get`、`journal.list`、`batches.get`、`requirements.artifacts`、`chat.list`、`tasks` 域 | 目标是什么？哪条做完了？定过什么决策？产物在哪？ |
| **T1 目录** | 一轮一行的清单（人话 / 回复 / 工具 / 成本 / 压缩边界 / seq 坐标） | 1 次调用锁定「哪一轮」；不用翻全文 | `history.overview({id, turnFrom/turnTo})`、`chat.sessions({id})` | 这摊活都干过什么？压缩前那轮做了什么？哪轮调的 read_image？ |
| **T2 定位** | 过滤后的命中行（片段 ≤200 字 + seq 坐标 + 游标） | 1–2 页定位具体条目；不烧 token | `history.search({scope:'session'|'timeline', id, q/kinds/turn/tool, beforeSeq})` | 「xxx」那句话在哪条消息？哪条工具失败了？ |
| **T3 原文** | 单条原文 / 工具输出全文（分片可续） | 只取需要的那一条 | `history.get({id, seq, offset, maxChars})`；tool 输出 `history.get({scope:'tool-output', ref})` | 把第 39 轮最终结论原文给我；某条 bash 的完整输出 |
| **T4 兜底/明细** | 任意只读 SQL、整段 `chat.history`、trace、content store、git / 文件 | 只在接口缺维度时用（schema 易错、易撞 64KB 截断） | `api.db.query`（单条只读；默认 200 行 / 上限 1000 / 64KB）、`chat.history`、`traces.recent`、`bash git/rg` | 跨房间统计「所有失败轮」；成本聚合；请求 manifest |

**查询顺序铁律**（写进压缩提示与 help）：
1. 先在 T0/T1 找（账本 + 目录），绝大多数「压缩后恢复状态」到 T1 就够；
2. 缺具体一段 → T2 定位 `seq`（带过滤，别裸拉）；
3. 要原文 → T3 `get`；被截断带 `nextOffset` 接着取，**不要重新搜**；
4. 只有接口确实没有的维度才下 T4，且优先 `db.query` 而不是 bash 拼 sqlite3；
5. 回复里带坐标（`turn` / `seq`），方便下一位（或下一轮自己）直接 `get`。

**按问题类型的固定处方**：
- 压缩后恢复八维 → `vars`/`journal`/`requirements` → `history.overview`（最近 20 轮）→ 缺的那段 `history.search` → `history.get`。
- 一个 bot 查另一个会话 → `chat.list` 找 `id` → `history.overview({id})`（一轮一行）→ `history.search({id, q/kinds/turn})` → `history.get`。
- 找某个工具的输出 → `history.search({id, tool, scope:'timeline'})` → `history.get` → `tool-output` 分片。
- 找回被压缩的原话 → `history.search({scope:'session', id, q, retired:'only'})` → `history.get`。
- 成本 / token / 失败率 → T4：`agent_turn_requests` 聚合或 UI 执行表（不靠翻原文）。

## 5. 存储 / 索引改造

1. **派生纯文本（解决搜 JSON 结构误中）**：给 `chat_entries` 与 `agent_session_messages` 各加一列 `search_text`（写入时由统一 `extractSearchText(item)` 生成：chat 正文 / notice 文本 / tool 名 + 参数摘要 + 输出预览 / reasoning 文本 / assistant text / user 信封里的 `text` 与 `chat` 正文；不含 JSON key、role 名）。写路径（insert entry / insert session row）+ 后台 per-item 回填。
2. **索引**：
   - `chat_entries`：FTS5 虚表 `chat_entries_fts(text, chat_id, seq UNINDEXED, turn UNINDEXED)`，用 **trigram tokenizer**（中文子串可搜；不足 3 字回退 `LIKE` on `search_text`）；
   - `agent_session_messages` 同理 `agent_session_messages_fts(bot_id, seq UNINDEXED, turn UNINDEXED, text)`（含 retired 行）；
   - 普通索引补：`chat_entries(chat_id, type, seq)`、`(chat_id, turn, seq)`；`agent_session_messages(bot_id, turn, seq)`。
3. **回填**：迁移 worker 分批（如每批 1000 行）算 `search_text` + 入 FTS；进度写 `agent_session_state`/运维表，search 回 `searchedThrough` 提示（未回填段可能漏，不静默）。
4. **清理**：retention 删 reasoning / tool 行时 FTS 随触发器/写路径同步删；search 命中可带 `expired?` 说明被清理。
5. **无新存储冗余**：正文不复制到第二份仓（数据仍在原表）；FTS 只是索引。

## 6. Token 与截断策略（统一约束）

- 列表类响应用 `limit`（默认 ≤20–50 行）+ `snippetChars`（默认 200 / 上限 400）+ **seq 游标**；每次响应 ≤ ~8 KB text。
- 文本类响应 `history.get` 默认 4 KB / 上限 16 KB；总长 > 上限必返 `totalChars` + `nextOffset`；`offset` 可任意跳（即可随机读）。
- **不在响应里藏截断**：`truncated` 只表示「还有更多页（`nextCursor`）」，不表示「内容丢了」；任何文本丢字都换成 `nextOffset` 可继续取。
- 与 `run_code` 64 KB / 输出 offload 120 字的衔接：history 接口自己就守预算，不会撞 run_code 的 cap；撞了也能拿坐标重来，不需要重新搜。
- help 文案统一写：`history.overview → history.search → history.get`；`search` 的 `q` 搜纯文本、不是 SQL/JSON。

## 7. 让 bot 会用（落点）

1. `api.ts` 描述（`apiHelp`）：`history.overview/search/get` 的用途 + 一条示例（带入参）。
2. `compaction.ts::selfcheckInstruction` 与 `turn-engine.ts` 的折叠提示：`旧原文没丢…` 改成三步 1 行（overview → search → get），保留 `sessionHistory` 也指向它。
3. 新增/扩写指南文档（本文件 §4 就是真源）：`docs/history-lookup.md`（短版给 bot 读的 skill / 知识）或并入 `diy-cli` skill——定稿时二选一。
4. 验收不只看接口：拿今天 3 个真实案例（#141 跨房查 #137/#100、#127 分析 #100、压缩后八维恢复）回归步数与 token。

### 7.1 给 bot 的短文案（设计稿，随实现注入）

压缩 `selfcheckInstruction` / 折叠 note 用这一句（≤2 行，省 token）：

> 找回历史三步：`api.history.overview({ id })` 看目录（一轮一行）→ `api.history.search({ id, q, kinds, turnFrom, beforeSeq })` 定位 seq（一页 ≤20 行，带 nextCursor）→ `api.history.get({ id, seq, offset, maxChars })` 取原文（截断带 nextOffset 接着取，不要重搜）。账本/决策先看 `requirements` / `journal`，别再先写 raw SQL。

`apiHelp('history')` 各条一句话：
- `history.overview`：这个房间的轮次目录（每轮一人话/回复/工具/成本 + seq 坐标）；
- `history.search`：在时间线 / 会话原文里按词/类型/轮/工具过滤，游标分页，只回片段与坐标；
- `history.get`：按 seq 或 ref 取单条原文/工具输出，`offset+maxChars` 可续读。

## 8. 实施顺序（后续批次）

1. migration + 写路径 `search_text` + FTS + 回填进度（apps/diy2/server 迁移 worker）。
2. protocol `history` 域 schema + app.ts handlers（overview / search / get），`db` store 层出查询函数。
3. 兼容：`chat.sessionHistory` → 新 search 薄壳；`chat.history` 不动；apiHelp labels。
4. 提示词：selfcheck / 折叠 note / 指南落点。
5. 单测（过滤 / 游标不丢不重 / 中文子串 / retired / 切片续读 / 跨房）+ lab 实测 + 三案例回归。

## 9. 未决问题

- 跨房间 `q` 搜索开多大（仅 `chatIds` 小集合 vs 无界）—— 性能与越权风险。
- FTS 中文 tokenizer（trigram vs 外部分词）与最小查询长度（1–2 字回退 LIKE 的代价）。
- overview 的「每轮一句话」是否用摘要轮（压缩摘要 / final reply 已有，不必再调 LLM）。
- tool 输出全文有多少走 `runs/tool` 文件 vs 库里 `data.result`（get 要统一覆盖两种）。
- 旧库回填期间 search 未命中是否要自动补扫（先给 `searchedThrough` 提示，不自动）。
