# 今日 chat 压缩行为评估 + 时间口径统一（2026-12-21）

> 状态：候选
> 出处：2026-12-21 会话（context 房间）— 读 `~/.diy2` 的 prod 数据（只读）所得；
> 同 PR 改了时间口径代码 + 加了 `time-caliber` 规范。

## 0. 一句话结论

**压缩本身的「折叠 + 找回」链路是通的**（15 次压缩后，每次的第一条命令都拉了最近 2–4 轮原文），
**但三处不合格**：① 压缩账不再落盘（`recordCompact` 是 no-op），只能翻 app log 一行（且没有
origin/reason/source）；② 手动压缩的 span 因为是根 span 被生产 10% 采样吃掉，trace 里查不到；
③ 找回深度偏浅 —— 全部只拉回最近 2–4 轮，没有一个 case 拉过被折叠的早期轮次（`turnFrom/turnTo`），
被压掉几百上千条时靠的是 vars 账本而不是历史原文。
**时间口径**有 4 类不一致（详见 §4），本轮已在分支修掉并加了判据 `scripts/check-time-caliber.mjs`。

## 1. 今日压缩清单（`~/.diy2/log/app/2026-12-21.log` 的 `压缩 …` 行 + `chat_entries` 的结论卡）

今日共 15 次真压缩，全部 `strategy: simple-drop`、`summarized: false`（不摘要）、`keepTurns=0`
（07:40 那一次是 `keepTurns=2`）。**10 次是面板上人点的「压缩」，5 次是自动的「工具定义变了」
（`bot-runtime` 不可控前缀换段，强制 0 轮）。**

| 时间 | 房间（bot 名） | 触发 | 折叠条数 | 压缩前 → 后 | 压缩后第一步的找回 |
|---|---|---|---|---|---|
| 07:40:21 | 01a2911b bot集成&API磨合 | 手动（keep=2） | 586 | 619 条 → 34 条 | history.messages turns:2 → turns:4 → 后续 search |
| 07:43:58 | 01a283a4 chat UI 重构 | 手动 | 1150 | 1150 → 1 | history.messages turns:2 → search「验收」→ turns:5 |
| 07:57:16 | 01a22eb2 架构规范性 | 手动 | 253 | 253 → 1 | history.messages turns:2（就这一条） |
| 07:59:28 | 01a28279 agent loop | 手动 | 436 | 436 → 1 | history.messages turns:2（就这一条） |
| 08:16:41 | 01a283a4 chat UI 重构 | 自动（工具定义变了） | 245 | 245 → 1 | history.messages turns:2 |
| 08:16:41 | 01a2911b bot集成&API磨合 | 自动（工具定义变了） | 215 | 215 → 1 | turns:2 → turns:5 → 多轮 search |
| 08:19:28 | 01a295d5 bug：cost | 自动（工具定义变了） | 332 | 332 → 1 | turns:3 → search |
| 08:27:58 | 01a22eb2 架构规范性 | 自动（工具定义变了） | 12 | 12 → 1 | turns:3 ×2 |
| 08:28:21 | 01a26c9f 需求批次 | 手动 | 875 | 875 → 1 | turns:2 → turns:4 |
| 08:37:12 | 01a28279 agent loop | 自动（工具定义变了） | 14 | 14 → 1 | turns:3 → search「实验」 |
| 08:42:16 | 01a286fd 赛马设计&指标发现 | 手动 | 269 | 269 → 1 | turns:2 → turns:4 |
| 10:28:23 | 01a26c9f 需求批次 | 手动 | 590 | 590 → 1 | turns:2（就这一条） |
| 10:30:59 | 01a295d5 bug：cost | 手动 | 400 | 400 → 1 | turns:3 → turns:2 |
| 10:31:08 | 01a283a4 chat UI 重构 | 手动 | 505 | 505 → 1 | turns:3 → turns:2+include tools |
| 10:31:35 | 01a2911b bot集成&API磨合 | 手动 | 498 | 498 → 1 | turns:3 |

> 数据片段（只读查询记录）：`agent_turn_requests` 首个后续请求 input 从压缩前 140k–629k
> 降到 25k–35k tokens（system + tools 的固定开销）。

## 2. 判据与结论

**判据（把「合格」拆成可核查的 5 条）**：

| # | 判据 | 今日结果 | 判定 |
|---|---|---|---|
| 1 | 触发合理：到线/超窗/前缀变才自动压；手动随时可压 | 5 次自动全是「工具定义变了」（跨 4 个聊天、21 分钟内），10 次手动 | ✅ 但见隐患 ③ |
| 2 | 兜底正确：压完不丢原文、能检索 | `agent_session_messages` 以 `retired_at` 标退休，行仍在；`api.history.*` 可查 | ✅ |
| 3 | 找回：压完必须让模型先自查（有指令 + 真调了历史接口） | 15/15 首步调 `api.history.messages`；11/15 追加了更宽 turns 或 `history.search` | ✅ |
| 4 | 找回**足够**：被折掉的轮次里真需要的信息找得回来 | **全员只拉最近 2–4 轮**；14 次没查过被折叠的早期轮次（`turnFrom/turnTo` 范围） | ⚠️ 偏浅 |
| 5 | 可审计：事后能从落盘数据复盘（何时、为何、压了哪段、谁发起） | **压缩账没落盘**（`recordCompact` 空实现）；只剩 app log 一行（无 origin/reason/source）；手动压缩 trace 被采样丢掉 | ❌ 不合格 |

### 2.1 「是否没有获取足够的历史」— 证据

- 15/15 都是 `history.messages({id, turns: 2/3})`：只拿最后两轮。对一次折掉几百条
  （如 1150 条 = 48 轮）的压缩，这等同于只看最后一句话。
- 只有 3 个 case 用过 `history.search`（01a283a4「验收」、01a295d5「混沌」、01a2911b「0.053 / T=35」），
  其余都靠 `vars` 里的账本 / journal / git 补状态 —— 能跑通，但**不等于「记住」**：
  早前口头约束 / 用户纠正如果只在旧对话里，没人去查就会丢。
- 建议（未做）：把自查指令的默认 pulls 从「最近两轮」改成「最近 N 轮 + 按被折叠的 `turnFrom..turnTo`
  做一次 search」，或者直接指引 `api.history.overview` 先看目录。

### 2.2 不合格项（可修）

1. **压缩账不再落盘**：`pkgs.ts/agent/entity-runtime/src/session-journal-table.ts` 的 `recordCompact`
   是 no-op（「先降为 no-op：它们本来就只给排查看……搬 otel span 之后再补」）。于是
   `CompactEvent` 里最有用的 `position`（`retainedFromSeq` / `turnFrom` / `turnTo`）、`budget`、
   `strategy` 都丢了；`logCompact` 只写 before/after/dropped/summarized，**不写 origin / reason / source**。
   → 今天要把 15 次压缩的「为什么压 / 谁压的」找出来，只能去翻 `chat_entries` 的
   `data.kind = 'compact-result'` 卡片（就是上面 §1 表）。
2. **手动压缩 span 被采样吃掉**：`forceCompact` 在轮外执行 ⇒ `diy2.compact` 是**根 span** ⇒
   生产 `TraceIdRatioBasedSampler(10%)` 把它采样掉。今日 trace 文件里 50 个 `diy2.compact` span
   只有 6 个带 `dropped`（真的压成了），其余 44 个是 `outcome: skipped`；
   **10 次手动压缩里只有 1 次（10:31:08）留下了成功 span**。
   （同上分支已改：**本地全采**，provider 侧恒 AlwaysOn；抽稀只留外送 OTLP 出口的 `sample-gate`，
   缺省 10% —— `config.traceSampleAll` 随之删掉，`apps/diy2/server/trace.ts`。）
3. **「工具定义变了」触发 5 连发**：08:16–08:37 跨 4 个聊天、5 次强制换段（keepTurns=0，整段历史清零）。
   本来机制要求「不可控前缀变了才换段」，但一天里 5 次说明 tools 定义在漂（同日多次改 tools /
   reload）。→ 建议查「工具定义变化」的根因（是否 `canonicalToolsOf` 对顺序/属性有非确定性），
   否则频繁换段 = 频繁丢上下文。
4. **备忘：`at` 重写**：`session-journal-table.ts::insertRows` 的 `at = Date.now()`（**写入时刻**）；
   压缩后用快照整份重插（`syncRowsToSnapshot` rewritten）时，note 行的 `at` 会刷成新时间。
   今天库里 26 条 `note` 里很多是同一条 note 被重插了两次（08:19:28 与 08:20:34 两次同文）——
   它是「时间戳语义 = 写入时刻」的副作用，不是重复压缩。

## 3. 建议（本轮没做，留给后续）

- `recordCompact` 接回：至少把 `CompactEvent` 的 `position` / `budget` / `origin` / `reason` / `source`
  落到 otel span（`diy2.compact` 已有 span，补齐属性即可）或独立账本表；`logCompact` 的 fields 也补 origin/reason/source。
- 手动压缩的 span 当前是根 span：要么挂在触发请求的 trace 上，要么给它一个显式的
  `sampling: always-on` 标记（否则生产永远查不到）。
- 自查指令加一句「先 `api.history.messages({id, turns: 2})` 看最后两轮，再用
  `api.history.search` 按被折叠范围的 turnFrom..turnTo 确认有没有漏的约束」。

## 4. 时间口径统一（同分支已改）

### 4.1 现状盘点

| 层 | 现状 | 判定 |
|---|---|---|
| 数据库 | 全部 `INTEGER` epoch 毫秒（`agent_session_messages.at` `chat_entries.at` `agent_turn_requests.at` `work_*.created_at` 等） | ✅ 与时区无关、可比；**不需要改** |
| 日志 / trace 文件 | `log/app/YYYY-MM-DD.log` 与 `log/trace/YYYY-MM-DD.jsonl` 文件名 = 本地日期（`dayKey` 用本地 getFullYear/getMonth/getDate）；记录里 `at` = `localISOString`（`+0800`） | ✅ |
| UI 执行表 | `TraceLedger` 把请求 / 工具行 `toISOString()`（UTC），span 行是 `+0800`，显示都 `slice(11,19)` | ❌ **同一张表差 8 小时** |
| history.overview / traces 读口 | `date: toISOString().slice(0,10)`（UTC 日期）；`at: toISOString()` | ❌ 凌晨 0~8 点日期差一天 |
| `get_time` / agent-demo `now` 工具 | 缺省返回 UTC，还标 `timezone: 'UTC'`；demo 的描述写「本地时间」却回 UTC | ❌ |
| 慢查询 span | `startTime` 用 `performance.now()` 的单调数 ⇒ `FileSpanExporter` 的 `at` 变 1970 ⇒ `log/trace/1970-01-01.jsonl`，下次按天清理当过期删掉 | ❌ 真 bug（今天 10:31 还在、10:36 就没了） |
| 其他记录字段（registry / service / backup manifest / case / 任务目录记号 / CLI） | `toISOString()`（UTC） | ❌ 与 rule#datetime 不一致 |
| 文档 / 知识库 | 只有 `rule/rule.md#datetime` 写的是正确口径（`+0800`）；docs 里没有 UTC 样例 | ✅ 无需改 |

### 4.2 已改（分支 `fix/time-caliber`）

- 加 `@diy-agent/time` 依赖（`entity-chat` / `service` / `migration` / `apps/diy2` / `agent-demo`）。
- `TraceLedger.tsx` / `TraceTree.tsx`：`toISOString()` → `localISOString()`；`localeCompare` /
  `.sort()` 排序 → `compareInstant`。
- `history.ts`：`date` 改 `localDateKey()`。
- `db-tracing.ts`：`startTime/end` 改 epoch 毫秒的 `[秒, 纳秒]`（不再是 `performance.now()` 单调数），
  并改 `noteSlowQuery(kind, ms, slowMs)` 去掉无用参数。
- `agent.ts` 的 `get_time`：缺省返回 `localISOString(now)` + 本机 IANA 时区。
- `agent-demo/server.ts` 的 `now` 工具：`localISOString()`。
- `traces-read.ts` / `traces-content.ts` / `bot-runtime.ts` / `service/src/index.ts` /
  `registry.ts` / `export-guard.ts` / `backup.ts` / `cli/instance.ts` / `task-dir.ts` /
  `case-capture.ts` / `turn-engine.ts`：记录的 `at` / `since` / `updatedAt` 一律 `localISOString()`。
- `scripts/check-sync.mjs` 的 stamp `at:` 也本地时区（脚本跑在依赖前，就地拼）。
- 保留 UTC 的唯一处：`version.ts::buildStampOf`（构建戳 UTC YYYYMMDDHHmm，semver 预发布号约定）——
  行内 `// time-caliber-ok: …` 逃生口声明。
- 新增规范 `docs/standards/time.md#time-caliber` + 判据 `scripts/check-time-caliber.mjs`
  （已挂 `./sha.sh check` 护栏区；`--list` / `--self-test`）。

### 4.3 留下的已知不一致（未改）

- `pkgs.ts/model/provider/.../deepseek/index.ts` 的峰谷时段用 `getUTCHours()` —— 官方口径就是 UTC
  （时段表见 `PEAK_MINUTES`），不是本地时区，保留但需记住。
- 历史数据里已有 `Z` 串不迁移（rule#datetime 已说明「只保证新写入」）。

## 5. 怎么复核这份结论

- 压缩 15 次：`rg -n '^.*"msg":"压缩 ' ~/.diy2/log/app/2026-12-21.log`（15 行）
- 找回第一步：查 `chat_entries` 中每个压缩时间之后的 `type='tool'` 且 args 含 `history.` 的条目
- 时间口径护栏：`node scripts/check-time-caliber.mjs --list`（应 0 违规）
