# 历史检索与还原系统（History Retrieval System）RFC v2

> 状态：**候选 RFC**（待评审；分支 `133-history-lookup`，未合 main。v1 草稿 `eb81d4496` 已被本版升级）
> 任务：#133 / 批 7。起因：2026-12-19 用户两轮要求 —— ① 现在接口零碎、无过滤、无分页、token 大、截断难定位，设计高效找回历史并给 bot 数据分级；② 参考 ChatGPT 建议，把设计升级为正式 RFC（不要只做三个查询接口）。
> 核心一句话：**让 bot 不再关心历史存在哪里，只关心如何找到它。**

## 1. 实测证据（2026-12-19，为什么必须做）

- 2026-12-19 全天（表 `chat_entries` type=tool 去重统计，当日 00:00–24:00）：3362 个工具调用；找历史 / 查别的会话 **199** 次（6 个 bot）：<!-- numbers-ok: 2026-12-19 全天实测统计（表 chat_entries / agent_turn_requests） -->bash `sqlite3` 82、`api.db.query` 37、`chat.sessionHistory` 34、`chat.history` 30、`chat.list` 6、`chat.sessions` 1；**66 次指向别的房间，31 次报错**（`no such column text/content`、`near "left": syntax error`、参数 `chatId` vs `id` 的 ZodError）。
- 最重样本：#141 turn 1 用 34 次跨查询（整轮 93 工具 / 1045 s / $0.069 / 7.6M input tok）；#127 turn 39 查 #100 用 16 次；#100 turn 221 用 14 次。
- 现有口短板：`sessionHistory` 只回 240 字 snippet、limit≤100、无游标、LIKE 打在原始 JSON（搜 `user` 命中所有 role）、给不了全文；`chat.history` 只有 `id+limit`、大房间 5–20 MB（#100 14,373 条 / 20.3 MB）、无过滤；`db.query` 万能但 bot 不熟 schema、默认 200 行 / 64 KB 截断。
- 数据散在：`agent_session_messages`（含 retired 行）、`chat_entries`（chat/notice/tool/reasoning）、`work_journal` / `work_requirements` / `work_batches` / `work_artifacts`、`agent_turns` / `agent_turn_requests`、tool 输出（`runs/tool/…`、`/api/tool-output?call=`）、内容仓 `content/`、trace、git/worktree。

## 2. 设计原则（不可破）

1. **不搬迁、不复制原文**：各源仍是 SoT 与自己的生命周期；History 层只做统一索引、定位、关联、读取（索引可随时删/重建）。
2. **摘要不替代原文**：压缩摘要 / agent memory 负责导航（P1），原始记录才是证据（P3）。
3. **搜索接口不是大数据接口**：先返少量定位信息（带 ref），要什么再用 `get` 精确取；任何截断都能续读。
4. **渐进检索 + 自主探索**：bot 可基于第一页结果自己缩范围、翻页、追踪关联；不依赖一次大回包。
5. **统一入口不等于统一存储**：一套 Resource Ref + 一套查询结果协议 + Source Adapter 注册表；新来源接入不改 bot 用法。

## 3. 历史资源模型（六类）与现有源映射

| 类别 | 是什么 | 现有来源（Source Adapter） |
|---|---|---|
| `conversation` 对话 | 人与 bot 的交流 | `chat_entries`(chat/notice)、`agent_session_messages`(user/assistant/tool) |
| `decision` 决策 | 定过什么、为什么 | `work_journal`(decision/review/pitfall)、requirements/batch（决策挂在 requirement 上） |
| `execution` 执行 | 做过什么、怎么跑的 | `chat_entries`(tool/error)、`agent_session_messages`(tool-call/result)、`agent_turns`/`agent_turn_requests`、trace、tool 输出文件 |
| `work` 工作 | 项目 / 任务进展 | `work_tasks`、`work_requirements`、`work_batches`、`work_project` |
| `artifact` 产物 | 实际产出与变更 | `work_artifacts`（lab/doc/PR/截图）、git commit、PR、工作区文件 |
| `memory` 记忆 | 长期记忆 / 压缩记忆 | 压缩 note / 摘要（`agent_session_messages` kind=note）、`agent_session_state.context_state` |

> 六类是**逻辑命名空间**，不是六张新表；每类由对应 Source Adapter 接入。

## 4. 架构：Catalog / Index / Resolver + Source Adapter

```
Bot / run_code(api.history.*)
        │
   History API（overview / search / get / related）
        │
 ┌──────┴──────────┬──────────────┐
 Catalog            Index          Resolver
（工作单元目录、      （FTS + 精确索引、   （ref → 真实源+locator
  索引状态、关系图）   游标、覆盖诊断）     → 读原文/切片）
        │
 Source Adapters（chat / session / journal / work / trace / artifact / legacy-files…）
        │
 各源原始存储（仍各自独立，不迁移）
```

**Source Adapter 契约**（新来源只实现它，不改 bot 用法）：

```ts
interface HistorySourceAdapter {
  source: string;                                  // chat | session | journal | work | trace | artifact | ...
  status(): { state: 'pending'|'indexed'|'partial'|'failed'|'retired';
              indexedThrough?: string|number; indexedAt: number };
  overview?(query: HistoryQuery): Promise<OverviewUnit[]>;
  search(query: HistoryQuery): Promise<SearchRow[]>;           // 只定位，不返全文
  get(ref: ResourceRef, range: GetRange): Promise<ContentSlice>;
  related?(ref: ResourceRef, relations: string[]): Promise<RelatedItem[]>;
}
```

**不采纳「每条消息一行 `history_resources` 镜像表」**（见 §12）：消息体不复制，Resolver 直接按 locator 读源表；只持久化三样派生数据：
- `history_units`（工作单元目录：一轮 / 一个任务 / 一个批次 —— overview 的行）；
- `agent_history_relations`（`from_ref, relation, to_ref`，关系图）；
- `agent_history_index_state`（每源索引状态 / 回填水位）+ 各源 FTS 表。

## 5. Resource Ref 规范（最先定稿的三件事之一）

- 形式：`history://<category>/<source>/<locator>`
  例：
  - `history://conversation/chat/<chatId>/entry/<seq>`
  - `history://conversation/session/<botId>/msg/<seq>`
  - `history://decision/journal/<chatId>/<seq>`
  - `history://execution/tool/<chatId>/<entrySeq>`（tool 输出全文用其内嵌 `outputRef`）
  - `history://work/batch/<batchId>`、`history://work/requirement/<id>`
  - `history://artifact/doc/<artifactId>`、`history://execution/trace/<traceId>`
- 规则：**对 bot 不透明**（只存、只传，不解析拼装）；不变（同一条历史永远同 ref）；`get` 以 `ref` 为主（`id+seq` 仅兼容过渡）。
- 搜索结果同时给 `location`（源内部坐标：chatId、seq、turn、source）让人/调试可读，bot 不需要它拼 ref。
- 旧 JSONL / 文件源也走同一 ref（`history://conversation/jsonl/<file>#L<line>` 之类），由 file adapter 解析。

## 6. 统一查询结果协议（最先定稿的三件事之二）

**搜索/目录结果行**：

```
{ ref, category, source, type,            // type: user_message|assistant_message|tool_call|decision|summary|turn|batch|artifact...
  at, title, snippet, contentLength,       // snippet ≤ snippetChars；contentLength 让 bot 判断是否要 get
  score?, location: { chatId?, botId?, turn?, seq?, turnId?, ... },
  evidenceLevel, status?, supersededBy?,   // 见 §9
  relatedCount }
```

**每次 response 必带**：

```
nextCursor: string | null   // opaque，服务端编码 {版本, 查询指纹, 排序, 模式, 各源位置, snapshotAt}
hasMore: boolean
coverage: {
  sourcesQueried: string[], sourcesAvailable: string[],
  complete: boolean, missingSources: string[],
  indexStatus: { [source]: 'indexed'|'partial'|'pending'|'failed' },
  searchedThrough: { [source]: number|string }, snapshotAt
}
budget: { maxResults, maxOutputChars, usedChars }
```

- **无结果 ≠ 不存在**：bot 必须看 `coverage`（未接入 / 未回填 / 还有下一页 / 范围只查了一部分都会明说）。
- **稳定游标**：不暴露各源 seq 给 bot 拼；cursor 绑定查询条件 + 排序 + 快照，查询变了继续用 → 报 `history/cursor-mismatch`。默认 `snapshot`（首屏固定各源水位，完整还原不重不漏）；`live` 后续可选。
- **Token Budget 是一等公民**：`budget: { maxResults, maxOutputChars, maxSnippetChars }`；字符预算控总输出，另附保守 token 估算。缺省：overview 2–4k 字符、search 3–6k、get 4–8k、tool 输出 4k/片。

## 7. 接口（四个原语 + 一个可选编排器）

### 7.1 `history.overview` —— 工作单元目录（先看这里）

input: `{ scope?: 'all'|'work'|'turn', chatId?, from?, to?, topic?, cursor?, limit? (≤50), budget? }`
output: `items: [{ ref, kind: 'turn'|'requirement'|'batch'|'task', date/at, topic, userIntent, result, sources: ['chat','journal','artifact'], related, turnFrom/turnTo?, chatId, counts? }], nextCursor, hasMore, coverage`
- **一行 = 一个历史事件/工作单元，不是一条消息**：一个需求从讨论 → 执行 → 验收尽量并成一个可浏览单元（`related` 指向它的聊天/日志/批次/产物）。否则 overview 又退化成聊天列表。
- 数据源：`history_units`（由 turns / work_requirements / work_batches 派生）+ 关联计数。

### 7.2 `history.search` —— 定位（过滤 + 游标 + 预算）

input:
```
{ q?, scope?: ['conversation','decision','execution','work','artifact','memory'],
  filters?: { time?: {from,to}, chatId?, agentId?, kinds?: [...], source?: [...], status?, batchId?, requirementId?, tool? },
  slots?: [..., { 精确字段: path/function/id/短语 }],     // 精确匹配层
  order?: 'time'|'seq'|'relevance', cursor?, limit? (≤50),
  snippet?: { before: 100, after: 200 } | snippetChars?, maxResults?/budget? }
```
output: `results[]（见 §6 行）+ nextCursor + hasMore + coverage + budget`
- 三种查询可组合：**全文**（词/短语）、**结构化过滤**（时间/agent/种类/来源/批次）、**引用直查**（已知 ref/locator → `get`/`related`，不必 search）。
- 返回**只做定位**：snippet + coords + contentLength；不返全文。
- `q` 匹配**抽取后的纯文本**（`search_text`），不匹配 JSON 结构字段（修掉搜 `user` 命中所有消息）。

### 7.3 `history.get` —— 取原文（结构化切片，续读不断链）

input: `{ ref, range?: {offset: 0, maxChars: 8000}, 切片优先 blocks?: true }`
output: `{ ref, totalChars, offset, returnedChars, nextOffset, hasMore, content, blocks? }`
- 优先按**消息 / 内容块 / 段落 / 执行事件**切片，再退字符偏移（不把 JSON/工具调用结构从中间劈开）。
- 截断只给 `nextOffset`（下一步续读），不是死路；`get` 永远不再需要重搜。
- 工具输出：`history://execution/tool/...` 的 get 给「工具名 + 参数摘要 + 输出首片 + outputRef」；全文用 ref 切片（覆盖库内 `data.result` 与 `runs/tool` 外置两种）。

### 7.4 `history.related` —— 关系追踪（最先定稿三件事之三）

input: `{ ref, relations?: ['discussed_in','implemented_by','verified_by','belongs_to','produced','supersedes','summarized_from'], limit? (≤20) }`
output: `items: [{ ref, relation, title, evidenceLevel, status?, at }] + hasMore`
- 从一条决策出发能直接找到：讨论它的对话 → 实现它的批次/需求 → 产出的文件/PR → 验收记录；从摘要找到其覆盖的原文。
- 关系来源：现有外键（journal.requirement、artifact.requirement、`agent_turns.turn_id` ↔ `chat_entries.turn_id`、`link` 表）+ 显式 `agent_history_relations`；关系是派生索引，可重建。

### 7.5 `history.find`（可选编排器，**暂缓到批次 D**）

`{ intent: 'decision'|'troubleshoot'|..., query, budget: { maxCalls, maxOutputChars } }` —— 内部自动 overview → search → 取少量带 ref 的结果；不取代底层原语，不先上（先让 bot 用三个原语、把可解释/可诊断做好）。

## 8. 搜索栈（不一开始上向量）

| 层 | 做法 | 何时用 |
|---|---|---|
| 1 精确匹配 | ID / 文件路径 / 函数名 / 关键短语（独立精确索引） | 找具体符号/路径/ID |
| 2 全文匹配 | FTS5 **trigram**（中文子串可搜）；<3 字回退 `LIKE` on `search_text` | 关键词检索 |
| 3 相关性 | 先做确定性排序 + 简单 rank（精确命中 > FTS rank；跨源 score 不做归一化比较） | q 有多个命中 |
| 4 关联扩展 | 命中后走 `history.related` | 还原整个过程 |
| 5 语义（向量） | **暂缓**（不做 embedding，保持本地可复现；后续可选） | 词不一致时 |

## 9. 可信度：证据级别与权威状态（两个维度）

| 级别 | 是什么 | 含义 |
|---|---|---|
| E0 | 原始 user 消息、工具原始输入输出、git 变更 | 直接证据 |
| E1 | 原始 agent 回复 / reasoning / 产物本体 | 原始记录，但不必正确 |
| E2 | 结构化确认记录（已验收需求、已回复批注、journal 里定过的 decision） | 已整理、经确认 |
| E3 | 压缩摘要 / 自动提取的 memory | 派生信息，不能冒充原话 |

- E2 与 E0 不是绝对高低：用户确认过的决策记录可能比 agent 当时一句回复更能代表**最终状态**。所以另设 `status: active | confirmed | superseded` + `supersededBy: ref`（旧决策不装当前决策）。
- 三种时间分开：`at`（事件发生）/`recordedAt`（系统落库）/`indexedAt`（进索引）—— 查询/排序默认按 `at`。
- E4（bot 自己推断）**不落库**；bot 答复里要区分「原始证据 / 摘要 / 推断」。

## 10. 数据优先级（P0–P4）与查询路由（不机械按层走）

**优先级**（不是机械顺序；按问题选入口）：

| 级 | 内容 | 为什么 |
|---|---|---|
| P0 | 当前需求/状态、已确认决策、journal、batch/task、产物索引、已注入 vars | 最可信、最易消费；**不一定最老** |
| P1 | overview 目录、session/compaction 摘要、memory、工作单元摘要 | 低成本知道「发生过什么」；只导航 |
| P2 | 精确历史检索（chat/session/journal/tool/trace） | 定位具体记录 |
| P3 | 原始证据（原文聊天、工具完整输入输出、压缩前上下文、原始 trace/JSONL） | 验证与还原时才取 |
| P4 | 兜底（只读 SQL、整段 timeline、文件遍历、git 历史） | 正常接口满足不了才用 |

**查询路由表**（取代固定 T0→T4）：

| 问题类型 | 首选 | 后续 |
|---|---|---|
| 现在项目做到哪里 | P0 | 必要时 P2 |
| 之前为什么这样设计 | P0/P1 | P2 → P3（读原始讨论）→ related |
| 上次讨论了什么 | P1 | P2 → P3 |
| 某个函数/文件在哪次改过 | P2 | P3（git/diff） |
| 某次执行的完整输出 | P2（execution/tool） | P3（get 分片） |
| 是否真的完成了某修改 | P0/P2 | P3 验证 |
| 很久以前的原始聊天 | P1 | P2（session/timeline）→ P3 |
| 某段压缩记忆的来源 | P1（memory） | P2 → P3（summarized_from） |

铁律：**别为了遵守层级多走无意义步骤**；问执行输出就直接 P2→P3。但任何「决策原因 / 用户原话 / 执行结果」都要落到 P3 原始证据才下结论。

## 11. 给 bot 的指南要内置（不只写文档）

注入三处：① `apiHelp('history')`；② system context `help:` 段的一小块固定 History 指令（≤10 条，精简，防压缩后忘）；③ 压缩 selfcheck / 折叠 note 的一句路径。

> 历史查询原则（注入版）：① 当前需求/已确认决策/账本优先于翻旧聊天；② 先判问题类型选数据域，不机械走层级；③ 不要一次性拉全部历史；④ overview 看目录 → search 定位 → get 原文 → related 追关联；⑤ snippet 只是定位，不是证据；⑥ 无结果先看 coverage/hasMore，不要认定不存在；⑦ 截断用 nextOffset 续读，不重搜；⑧ 摘要/memory 不能冒充原始记录；⑨ 决策原因/用户原话/执行结果尽量读原始证据；⑩ 别为查历史先做全量 SQL 或完整 Timeline。

标准路径：`判问题类型 → 选首选域 → overview/search → 看 coverage/hasMore → get 原文 → related 追关联 → 结论并标证据`。

## 12. 索引与存储（SoT 不动；索引可重建）

- **派生 `search_text`**（写入时生成 + 后台分批回填）：`chat_entries`（chat 正文 / notice 文本 / tool 名+参数摘要+输出预览 / reasoning / assistant 文本）、`agent_session_messages`（user 信封提取 text+chat / assistant / tool-call 名 / tool-result 文本 / reasoning）、`work_journal`（text）。
- **FTS5 trigram**：`chat_entries_fts`、`agent_session_messages_fts`、`work_journal_fts`；短词（<3 字）回退 LIKE on `search_text`；精确索引给路径/ID/函数名。
- **游标/分页**：服务端 opaque cursor（按 seq/time + 各源水位），不用 offset；`snapshot` 默认。
- **索引状态**：`agent_history_index_state(source, status: pending|indexed|partial|failed|retired, indexedThrough, indexedAt)`，回填增量（每批 1000 行）；search 的 `coverage` 如实反映（**不静默漏**）。
- **清理同步**：retention 删 reasoning/tool 行时 FTS 同步删；命中可带 `expired?`。
- **不做的**：不把每个消息行复制进 `history_resources`（双份存储、易失步）；只落 `history_units`（工作单元）+ `agent_history_relations`（关系）+ 索引状态 + FTS。Ref 由 (source, locator) 现算/校验。
- 旧 JSONL / 文件：实现一个 file adapter 就能被 index/ref 覆盖，不改 schema、不批量转换格式。

## 13. 兼容与收窄

- `chat.sessionHistory` → `history.search({scope:['conversation'], source:['session']})` 的薄壳（旧形状 + 新 cursor/hasMore）。
- `chat.history` 保留给前端（默认 400、tool 裁 120 字不动），文档/prompt 不再推荐 bot 全量拉。
- `api.db.query` 保留为 P4 兜底（只读护栏不变）。
- 现有 `requirements.* / journal.list / batches.get / chat.sessions / chat.list` 保留（P0 直入口），不强行并成 history.search。

## 14. 验收：看 bot 能不能找回来（不是接口能不能跑）

真实问题测试集（先 10–12 个，覆盖 20 类场景剪枝）：某次决策+原始讨论、用户原话、某次 tool 输出续读、旧批次+产物、跨源命中、中文短词（2 字）、多结果稳定分页、索引未完成提示、摘要→原文、旧 JSONL/文件、新旧决策 supersedes、跨房间查询。

量化指标（固定测试集统计，不只看 demo）：
- 普通历史查询 **≤2 次**工具调用；复杂历史还原 **平均 ≤5 次**（今天样本是 34 / 16 次）；
- 首次定位回包 **≤6 KB**（页面预算内）；
- 原文还原**不因分页/截断丢内容**（每条命中都能 get 到完整原文）；
- 无结果必须能说清「是没找着还是没覆盖」；中文 2 字短词有效；跨源/跨房不越权。

## 15. 实施路线（四批，先 A 后 B/C/D）

- **A 统一入口与原语**（最高优先）：Ref 规范、Adapter 接口、`overview / search / get`、统一 cursor、token budget、coverage。验收：bot 不再需要知道底表名/文件路径/Seq 规则。
- **B 索引与回填**：接 chat / session / journal / work；FTS5 + search_text 回填、index_status、重建；旧文件源 adapter。
- **C 关系与还原**：`agent_history_relations` + `history.related`；requirement/batch/journal/artifact/turn 关联；decision 证据级别 / superseded。
- **D bot 检索优化**：注入指南（system help + apiHelp + 压缩提示）、可选 `history.find`、复杂历史还原测试集 + 指标看板；后续再接 Context Builder 按需回忆（不在本批）。

## 16. 对 ChatGPT 建议的取舍（v1 → v2 变更）

| 建议 | 处理 | 说明 |
|---|---|---|
| 六类历史资源 + 统一模型 | **采纳** | 映射到现有源（§3），不新建六张表 |
| Catalog / Index / Resolver + Source Adapter | **采纳** | 加 Adapter 契约（§4）；新增来源不改 bot 用法 |
| Resource Ref 为统一引用、get 以 ref 为主 | **采纳**（三件先定稿之一） | §5；`seq` 只做兼容过渡 |
| `history.related` 关系追踪 | **采纳**（三件先定稿之一） | §7.4，批次 C 落地 |
| 统一查询结果协议 + `coverage` / 索引状态 | **采纳**（三件先定稿之一） | §6；「无结果≠不存在」写入指南 |
| 稳定 opaque cursor（snapshot/live） | **采纳** | snapshot 默认；live 后置可选 |
| Token Budget 一等公民 | **采纳** | 字符预算 + 保守 token 估算（§6） |
| 数据优先级 + 查询路由表（不机械 T0→T4） | **采纳** | 改名 P0–P4 + 路由表（§10），修正 v1 的机械顺序 |
| Evidence Level + authority/superseded | **采纳** | E0–E3 + status/supersededBy + 三种时间（§9）；E4 不落库 |
| 指南注入 system help / apiHelp | **采纳** | §11 精简 10 条版；不写长文进常驻上下文 |
| 分层搜索（精确/FTS/LIKE/关系/向量） | **部分采纳** | 前四层采纳（§8）；**向量暂缓**（本地可复现优先） |
| `history_resources` 每条消息一行镜像表 | **不采纳** | 复制消息体 + 失步；改为 work unit + 关系图 + 各源 FTS，Resolver 直读源（§12） |
| `history.find` 编排器 | **暂缓（批次 D）** | 可选项，不先上；避免隐藏多步副作用与不可控 token |
| `order: relevance` 跨源分数 | **修正** | 先确定性排序 + 简单 rank；跨源归一化分数后置 |
| 20 个真实问题测试集 + 量化指标 | **采纳** | 先 10–12 个真实案例起（§14） |
| Context Builder 主动回忆 | **后置** | 未来方向；本批不做，避免每轮扫全历史 |

## 17. 未决问题

- 跨房间 `q` 搜索开多大（`chatId` 小集合 vs 无界）——性能与越权边界。
- FTS 中文最小查询长度（2 字回退 LIKE 的代价）与精确索引的覆盖字段。
- 精确索引用 FTS 的 unicode61/tokenchars 还是单独索引（路径/ID 查询的精确性）。
- `history_units` 的粒度与生成时机（turn 结束时 / migration 回填）；「每轮一句话」用 final reply 还是摘要。
- 旧文件源具体有哪些（content store `requests/blobs`、`log/trace/*.jsonl`、`runs/tool`、git）→ 各自 adapter 优先级。
- 回填完成前未命中是否自动补扫（先如实报 coverage，不自动）。
