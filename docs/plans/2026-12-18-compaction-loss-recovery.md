# 会话压缩的损耗与历史找回（2026-12-18，任务 #131）

> 状态：定稿 · 2026-12-18 已实现并合入；下面「损耗点」是**当时的现状记录**，均已按「改动」修掉，留档备查。
> 同日后续 PR #1103 又补了：system 快照持久化（重启用旧 system）+ 不可控前缀换段强制 `keepTurns=0` + 八维自查（见 `context-snapshot.test.ts` / `context-prefix-stability.test.ts`）。

## 现状机制（代码路径）

| 环节 | 位置 | 事实 |
|---|---|---|
| 触发 / 边界 | `pkgs.ts/agent/compaction/src/select-kept-boundary.ts` | 触发线 `W − max(10%W,16k)`；保留量按 `keepTurns`（默认 0 = 一条不留，`dropAll`；**不可控前缀换段除外：恒强制 0 轮**）；切点吸附 user + 轮首 |
| 策略 | `pkgs.ts/agent/agent/src/compaction.ts` | `simple-drop`（只算边界）与 `summary-fold-drop`（`createSummaryCompactor` 在同一边界上摘要被丢段） |
| 落盘 | `pkgs.ts/agent/agent/src/turn-engine.ts::compact / applyCollapsedNote` | 压完把 transcript 换成一条 `origin:'note'` 的说明（`[更早的 N 条消息已折叠]`），其余条目弃用；`journal.recordCompact` |
| 会话日志 | `pkgs.ts/agent/entity-runtime/src/session-journal-table.ts` | `agent_session_messages` 以 `retired_at` 标退休（**不删行**）；`load()` 只读 `retired_at IS NULL` |
| 轮内水位 | `pkgs.ts/agent/agent/src/context-guard.ts` | 超线时把本轮请求里最早的 tool 输出换成 marker（只影响本次请求） |
| 摘要输入 | `compaction.ts::createSummaryCompactor` | `droppedText = removedEntries.map(e => JSON.stringify(e.message.content)).join('\n')`，>60k 字就取前 20k + 后 40k |

## 本机实测（~/.diy2/diy2.db，只读）

任务 #131 的 bot（`01a27ce3-3e81-72e5-99a8-423fa152a895`）会话日志：

- `agent_session_messages`：5015 行 / 8,120,800 bytes；`retired_at IS NOT NULL` 4627 行（**历史原文都还在库**）。
- 内容结构（按 message JSON 统计）：`tool-result` 输出 **5.14 MB ≈ 63%**；assistant/reasoning 文本 133 KB；真正的对话文本 54 KB；user 信封 6.6 KB。
- 历史压缩事件（turn 66，manual）：before 290 条 / 495,631 字符 / 152,944 tokens → after 1 条 / 90 字符 / 23 tokens；`summarized=false`（默认不摘要）。

## 损耗点（当时现状；均已按「改动」修掉）

1. **摘要输入是「工具输出海」**（`compaction.ts` 摘要策略那一层）
   - 被丢段先 `JSON.stringify(content)` 拼成一整串，再 60k 字符截断（前 20k + 后 40k）。
   - 真实语料里 63% 是 tool 输出（单条最长 61 KB）⇒ 60k 预算绝大部分被工具日志和 JSON 语法占掉，**人说过的话、定过的决策反而被截掉**；送进摘要模型的有效信息密度低。
2. **压缩自身的花费不可见**
   - `CompactEvent.usage` 写的是 `this.lastUsage`（上一轮主请求用量），不是这次摘要调用的用量；`generateText` 返回的 `usage` 被丢弃，日志里看到的 `usage=116554/686` 与摘要无关。
3. **压缩后旧历史没有检索入口**
   - 原文仍在 `agent_session_messages` 的退休行里，但 `load()` 只读活行；`chat.history` 是房间公共层、且要 `id` + 默认 400 条；没有任何 API / 工具能按关键词或轮号找退休行。bot 只能靠 journal(24 条) / git / worktree 重新猜状态。
4. **折叠说明不带位置与淡化入口**
   - note 只有 `[更早的 N 条消息已折叠]`（90 字符），不告诉接手者「被折的是哪些轮、原文在哪、怎么查」；`deriveCompactPosition` 算出的 `turnFrom/turnTo` 只进了压缩账，没进 note。
5. **自查指令不提可用工具**
   - `selfcheckInstruction` / `compactInstruction` 让 bot 「用工具查 journal / git / 文件」，但没提可以检索被折叠的原文。

## 改动（见同 PR）

- 摘要输入按条目类型裁剪（tool 结果只留「工具名 + 首行 + 长度」，assistant 只留文本，跳过 reasoning / tool-call 参数；user 消息保留），再把 60k 预算用在有效信息上。
- 摘要调用真实 usage 落进 `CompactionResult.summaryUsage` → `CompactEvent.summaryUsage`（span / log 一并带）。
- 新增 `chat.sessionHistory`（run_code 可调）：按关键词 `q` / 轮范围 / seq 范围查 `agent_session_messages`（含 retire 行），回 seq / turn / role / 片段。
- 折叠说明 note 带上被折叠的轮范围与检索入口；自查 / 摘要指令同步提示检索入口。

## 实测（lab 上跑 prod 数据副本，2026-12-18）

- **实验环境**：prod `~/.diy2/diy2.db` 用 `VACUUM INTO` 拷到 `run/diy2/lab/diy2.db`（657 MB），
  lab 实例（本 PR 源码，`./sha.sh lab --app diy2 -p 0`，端口 54015）。
- **对象**：今天创建的任务 #134「会话上下文增强」（`01a28790-9416-72f5-b170-02456797cd49`），
  压缩前 400 条 / 597,377 字符 / 178,682 tokens（估算）、6 轮，模型 `gh@commandcode/deepseek/deepseek-v4.1-flash`（峰价 2×）。
- **压缩**：`chat.compact { keepTurns: 0, summarize: false }`（无摘要）→
  `simple-drop` 187 ms、**零 LLM 调用（$0）**；400 条 → 1 条 note（168 字符 / 52 tokens 估算）；
  note 正文：`[更早的 400 条消息已折叠] / 旧原文没丢（轮 1–6）：run_code 调 api.chat.sessionHistory({ id, q }) 按关键词检索`。
- **找回轮（turn 7 自查）**：6 步 / 9 次工具调用 / 67.4 s；
  input 173,950（cacheRead 141,824，非缓存 32,126）、output 1,974、cost **$0.01286**；
  首步 input **25,247 tokens**（压缩前同口径 178,682 → 14%）；
  对照上一轮（turn 6，未压缩）：7 步 / input 1,510,078 / cost $0.07606。
  9 次工具调用：requirement_list 1、journal 2、bash 4、run_code 2；其中 2 次是浪费（`batches.get({batch:"1"})` 参数错一次、worktree status 查重一次）。
- **找回效果**：bot 靠账本 / journal / git / worktree 把状态找齐（目标、批 1 三条需求 done、worktree `134-session-repo`、
  提交 e6255fc38 + 70c02a533、PR #1086 等）；同时在 lab 调 `chat.sessionHistory { id, q:"134-session-repo", turnTo:6, limit:5 }`
  返回 5 条 `retired:true` 的旧行片段（seq 83470–83475 等）——旧原文可检索。
- **判定**：压缩本身几无损耗（187 ms/$0），找回轮 6 步、~$0.013（前一未压缩轮 $0.076），
  上下文从 178,682 → 52 tokens（估）；但搜索按 seq 降序、默认 20 条，关键词很常见时旧行会被新行挤到后面（需 `turnTo` 或加大 limit）。
