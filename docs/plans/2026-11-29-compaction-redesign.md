> 状态：草稿
>
> **2026-12-01 已落地（##58，手动压缩这条）**：手动压缩改成「消息驱动」—— 点「压缩」只落一条普通消息
> （指令原文可展开）并按 job 同一条投递路叫醒 bot；bot 自己写检查点、调 `compress` 工具落盘（`summary`
> 参数化，`CompactionInput.providedSummary` 通路），落盘后会话里出结论卡（嵌在该轮 trace 内）。
> 旧的「后台偷跑 LLM 摘要 + compactId 进度 / 取消状态机」**整体拆除**；**自动压缩**（预算触发的每轮
> Compactor，即本文讨论的链）保持原样未动 —— 本文关于自动压缩的分析与目标设计仍然有效。

# 压缩链路：现状梳理与重设计（2026-11-29）

## 0. 这份文档想解决什么

起因是一个具体故障：房间 `task-mwlxxv3u` 报「折叠了 1~310 轮，却没有摘要」。查下去发现摘要其实在，只是**不可见、不带头尾、失败无痕**。

但只修那一条不够。把压缩相关的代码摊开看，问题是**同一个概念在四个地方各长了一遍**，而其中只有一份（diy1 的 diy-app）把「压缩」当成了有账可查的事实。diy2 移植过来时，账本那一层没有跟着搬，只剩下「把早期消息换成一坨文本」。

所以本文分两部分：**先把现状摊平（第 1~5 节），再给目标设计（第 6~9 节）**。所有数字都给了出处，可以逐条核对。

---

## 1. 一个词，三件事

「压缩」在这个仓里实际盖了三件互不相同的事，它们被塞进同一组 `CompactPolicy` / `CompactBudget` / `CompactEvent` 里：

| 事 | 做什么 | 粒度 | 代码 |
|---|---|---|---|
| **A. 工具结果裁剪** | 单条 tool 输出留头尾 | 一条消息内 | `compaction/src/compaction.ts`（`toolResult` / `headtail` / `reasoningClip`，约 600 行） |
| **B. 历史折叠** | 丢掉早期消息，切点只落在 user | 一段消息 | `select-kept-boundary.ts` + 各层的 compactor |
| **C. 摘要生成** | 把丢掉的 B 压成一段文本 | 一次折叠 | `summary.ts` + 三个调用方 |

后果：

- `policy.summary` 指 A（工具结果的摘要呈现），`history.limit.summary.mode` 指 C（历史摘要）—— **两个 `summary` 含义完全不同**，且都在 `AutoCompactConfigSchema` 里；
- `CompactEvent.dropped` 只在 B 有意义，`summarized/summary/summaryError` 只在 C 有意义，但它们共用一个事件类型；
- UI 上「压缩」面板同时展示三类动作的结果，用户无法分辨「这次到底压了什么」。

> 建议（第 7 节阶段 3）：把 A 改名 `clip`，从 `Compact*` 里拆出去。压缩只指 B+C。

---

## 2. 四套实现

| # | 层 | 文件 | 行数 | 消息模型 | 「压缩到哪」记在哪 | 摘要落到哪 |
|---|---|---|---|---|---|---|
| 1 | 判据库（无状态） | `pkgs.ts/agent/compaction/src/*` | 2379 | 泛型 | 不记（纯函数） | 只提供 `SummaryData` + 兜底渲染 |
| 2 | **diy2** | `entity-runtime/src/compaction.ts` | 290 | `TranscriptEntry` | **内存 `this.collapsed`** + `session_state.collapsed` | `transcript[0]` 一条 `origin:'note'` |
| 3 | **diy1 bot** | `bot/src/compaction.ts` + `chat.ts` | 342 | `ChatMessage` | `<会话>/compaction.json`（`cutSeq`/`dropped`/window/retain/summary） | 一条 `human` 消息 + 状态文件 |
| 4 | **diy-app** | `local-agent.ts`（压缩段） | 6735 总数 | 自己的 | `compact.jsonl` 账本 + `compact-state.json` 快照 | `details.summary`（走 `summary.md` 模板渲染） |

判据库 2379 行本身也是三代叠加：

| 文件 | 行 | 时期 / 语义 |
|---|---|---|
| `compaction.ts` | 1316 | A + B + C 混在一起，还含 v1→v2 结构迁移 |
| `compact-config.ts` | 165 | ##442「零旋钮」（触发线 = 窗口 − max(10%,16k)） |
| `history-limit.ts` | 186 | 旧字段（`triggers` / `limitTokens` / `summary.enabled`），读时忽略并出声 |
| `compact-when.ts` | 143 | UI 文案真源 |
| `select-kept-boundary.ts` | 137 | 现行切点判据 |
| `summary.ts` | 175 | `SummaryData` + 抽取 prompt + 兜底渲染 |
| `compact-points.ts` / `compact-example.ts` / `index.ts` | 59 / 188 / 10 | 文案、示例、barrel |

→ **一份判据、四种消费方式**。每加一个字段（比如本文开头的 `created`），要在四个地方各接一次；漏一处不会有编译错误。

---

## 3. 移植断层：diy1 有、diy2 丢了什么

这是「为什么 diy2 的压缩看起来像半成品」的直接答案。diy1（diy-app）那边压缩是一个**有账本的事实系统**：

| 能力 | diy1 实现 | diy2 现状 |
|---|---|---|
| 压缩账本 | `compact.jsonl`，append-only，一条 `CompactEventRecord` 内含 `droppedIds` / `summary.details` / `policy` / `undo(ref)` | **无** |
| 生效边界快照 | `compact-state.json`，O(1) 读（否则每步要扫 274 MB 的账本） | **无** |
| 边界锚点 | `cutSeq` + `keptFromTurnId` + `llmLine` 偏移 | 只有 `collapsed`（一个数字） |
| 重启重建 | `applyPriorBoundary(history, prev)` 用 `cutSeq` 精确定位切点 | **无**（见 §5-I3） |
| 摘要按 id 查 | `effectiveCompactRecord(compactId)` → `details.summary` | 无（摘要只在 note 文本里） |
| 撤销压缩 | `undo(ref)`，且判据是「undo 必在它之后」 | **无** |
| 格式断代 | `schema-break` / `truncated` 两种显式状态，断代有可见标记 | **无** |
| 手压边界 | `turns.jsonl`（`compactToKeepRounds`），并有回落逻辑 | 手动 `force` 直接跑，只留内存事件 |

diy2 全身上下只有两样东西承载「压缩过」：

1. `session_state.collapsed` —— 一个累计消息条数；
2. `transcript[0]` 一条 `origin:'note'` 的文本 —— `"[更早的 N 条消息已折叠]" + 摘要正文`。

**这两者之间没有任何约束**，也没有任何东西记录「这个 N 对应哪一段消息」。

结论：diy2 的压缩是**从 diy1 移植时只搬了「折叠 + 摘要文本」两件，把「账本 + 边界 + 重建 + 撤销」整套留在了原地**。

---

## 4. 概念词表：一名多义 / 一义多名

| 词 | 出现处 | 歧义 |
|---|---|---|
| `collapsed` | `session_state.collapsed`、`SessionInfo` | 语义是**消息条数**，但口语/文档里常说「轮」。房间 `task-mwlxxv3u` 的值 4525 与 87 次压缩的 `dropped` 累计 4174 量级吻合，不是轮数 |
| `dropped` | `CompactEvent.dropped`、`CompactionResult.dropped` | 同名不同义：一个是**本次**丢了多少，一个是**累计** |
| `cutSeq` | diy1 `BotCompactionState` | diy2 **完全没有**（`rg cutSeq pkgs.ts/agent/entity-runtime/src` 无结果） |
| `turns` | `SummaryData.turns` | 有时是「被丢的轮数」（实测恒 0，见 §5-I5），有时是 turn 号 |
| `summary` | 四种类型 | `CompactionResult.summary` 是**渲染好的字符串**；`SummaryData.summary` 是结构化对象；note 里的 `summary` 是文本；`policy.summary` 又是 A 的开关 |
| `summarized` / `summaryError` / `summaryText` / `summaryData` | 四个投影 | 同一事实的四种投影，各自在不同层消费 |
| `note` | `TranscriptEntry.origin` | 既是「折叠说明」又是「摘要容器」，还可能是「压缩失败提示」 |
| `history.limit.summary.mode` vs `policy.summary` | `compact-config.ts` | 两个 summary，一个指 C，一个指 A |

---

## 5. 五条被违反的不变量（附实测证据）

### I1 · 折叠必须有源范围

现在 note 只有文本，没有「从哪到哪」。后果：无法回答「这段摘要覆盖到哪」，也无法在重启后校验。

**实测**：`task-mwlxxv3u` 的 `entries[0]` 是 776 条里**唯一没有 `turn` 字段**的一条 —— 任何按 turn 统计的工具都会把它当「不存在」，于是出现「1~310 轮凭空消失」的观感。

### I2 · `collapsed` 应该是派生的，不是独立计数

`session.ts::compact()`：

```ts
this.transcript = result.entries;
this.collapsed += result.dropped;        // 无条件推进，不看摘要有没有生成
this.applyCollapsedNote(result.summary); // summary 可以是 undefined
```

同一个事实（折叠了多少）有两个写者（内存 `collapsed` + `session_state`），没有互相校验。

### I3 · 重建必须可验证

diy2 重启时靠「`transcript[0]` 是不是 note」判断要不要重贴摘要，而不是靠边界锚点。只要那个位置被别的条目占了（预算裁掉、顺序变化、迁移），摘要在下一次重建时就悄悄消失——没有任何报错。

对照 diy1：`applyPriorBoundary` 用 `cutSeq` 精确定位，找不到切点就**原样返回、不猜**。

### I4 · 失败必须可见

`createSummaryCompactor.degraded()` 在摘要失败时：

```ts
priorText === ''
  ? { ...result, summaryError: reason }                      // 没旧摘要 → 只有 error
  : { ...result, summary: priorText, summaryError: reason };  // 有旧摘要 → 沿用旧文本
```

这个 `summaryError` 只挂在 `CompactEvent` 上，然后：

| 落点 | 现状 | 证据 |
|---|---|---|
| `apps/diy2/server/app.ts::logCompact` | data 里只有 `after/before/dropped/durationMs/strategy/turn/usage` | `rg -h "压缩" ~/.diy2/log/app/*.log`（抽一行的 data 键集） |
| `events` 表 | 0 行 | `select count(*) from events where event like '%compact%'` |
| `this.events` | 内存，最多 10 条 | `session.ts` `if (this.events.length > 10) this.events.shift()` |

→ 「这次摘要失败了」在落盘层**完全不可见**。

### I5 · 摘要的 `turns` 不可信

`createSummaryCompactor` 用 `new Set(removedEntries.map(e => e.turn)).filter(...)` 算轮数。被丢条目若都不带 `turn`（pending 推进来的、或 note 自己），Set 为空 → `turns = 0`。

**实测**：`task-mwlxxv3u` 的摘要头是 `<summary turns="0">`，而这次折叠覆盖了 1~310 轮。

### 附：这个房间的压缩历史（证明「摘要过期」不是偶发）

| 观察 | 数 | 出处 |
|---|---|---|
| 压缩次数 | 87 | `~/.diy2/log/app/2026-11-25..28.log` 中 `msg` 含 `压缩 model @task-mwlxxv3u` 的行 |
| `dropped` 累计 | 4174 | 同上，`data.dropped` 求和 |
| 其中 `dropped=1` | 57 次 | 同上（只丢了 1 条也叫「压缩」） |
| 摘要内容对应的话题 | 「用户澄清的对象是三个 bot」（原文如此） | 会话 `entries[0]` 正文 |
| 覆盖范围 | 1~310 轮 | 会话 `entries[1..]` 的 turn 起点 311 |

→ 87 次压缩后，摘要仍停在房间最早期。这正是用户说的「bot 经常忘记」的直接机制。

---

## 6. 目标设计：Fold 作为一等事实

### 6.1 一个结构

把「折叠一次」做成一个**不可拆的单元**（不是一段文本）：

```ts
interface Fold {
    id: string;                    // fold-<ts>，可被 undo 引用
    cutSeq: number;                // 折叠边界：保留段第一条的 seq
    fromTurn: number;              // 被折叠的范围（闭区间）
    toTurn: number;
    turns: number;                 // toTurn - fromTurn + 1，**派生**
    dropped: number;               // 被丢的消息条数，**派生**（不是独立计数）
    summary: SummaryData | null;   // 结构化（渲染文本随时可由它重算）
    degraded?: { reason: string; at: number };  // 摘要失败：折叠仍生效，但必须显式
    at: number;
    by: 'auto' | 'manual' | 'recover';
}
```

三条硬性关系：

- `Fold` 是唯一真源；`transcript[0]` 的 note 与 `session_state.collapsed` 都是**它的投影**；
- `cutSeq` 单调递增；恢复时用 `cutSeq` 定位（照抄 diy1 的 `applyPriorBoundary` 判据：找不到就原样返回，不猜）；
- `degraded` 非空时，UI 与摘要头都要写出来（`<summary degraded="摘要生成失败：…">`）。

### 6.2 状态归谁

| 读者 | 读什么 |
|---|---|
| 会话重建（重启） | `Fold`（按 cutSeq） |
| 上下文投递 | `Fold.summary` 渲染结果 |
| UI 压缩面板 / 诊断 | `Fold[]`（含历史） |
| 日志 | `Fold` 一行摘要 |

落点建议：`events` 表（已有的 append-only 表），`event='fold'`，`data=Fold`。**不新建表**——压缩本来就是事件，且 events 已有 subject/actor/at 的语义。

> 注意：diy1 的 `compact.jsonl` 之所以单独一个文件，是因为它要存「被裁原文」（274 MB 级别）。我们只存 Fold（几百字节），events 表完全放得下。

### 6.3 不变量（应写成断言或测试）

| # | 不变量 | 违反时 |
|---|---|---|
| I1 | `fold !== null` ⟺ `collapsed > 0` | 启动时报错并降级为「无折叠」（宁可全量投） |
| I2 | `fold.cutSeq <= 保留段最小 seq` | 重建时拒绝该 Fold，走全量 |
| I3 | 恢复后 `transcript[0]` 必须是 Fold 的渲染结果 | 重建时校验，不一致则重建 note |
| I4 | `summary === null` ⇒ `degraded !== undefined` | 拒绝写 Fold（或写但 UI 标红） |
| I5 | `turns` 由 `fromTurn/toTurn` 派生，不单独存 | 类型上就不给写 |

### 6.4 失败语义（三种，现在是两种混在一起）

| 情形 | 行为 |
|---|---|
| 摘要生成失败 | **折叠照做**，`fold.degraded` 记录原因；note 显式写「摘要未生成（原因）」 |
| 折叠本身失败（切点算不出） | 不折叠，原历史照投，落一条 `fold.skipped` |
| 用户取消 | 整次作废（现状已正确：`compactor` 抛错 → `session` 不动 transcript） |

---

## 7. 迁移路径（四个阶段，每个都能独立上线）

### 阶段 0 · 可观测（0.5 天，无结构变化）

- `logCompact` 补 `summarized` / `summaryError`
- `events` 落一条 `compact`（data = 现有 `CompactEvent`，先不换结构）
- 修 `turns=0`：`removedEntries` 都没有 turn 时，回退用 `input.turn` 与切点之间的轮数

**验收**：随便跑一次压缩，`select ... from events where event='compact'` 有行，且 `summaryError` 可查。

### 阶段 1 · Fold 结构（1 天）

- `entity-runtime` 引入 `Fold`（`compaction/fold.ts`），`session.compact` 写 events
- note 的 `data` 带 `fold`（`origin:'note'` 保留，兼容旧代码）
- 恢复路径改成「读 events 最新 fold → 按 cutSeq 定位 → 校验」
- 旧数据：现有 note 转 `Fold{degraded:'legacy: 无源范围'}`（一次性迁移，只读时补）

**验收**：`task-mwlxxv3u` 的真实会话副本回放，能回答「摘要盖到哪」；把 note 手工删掉后重建，摘要能自己回来。

### 阶段 2 · 两套实现合一（2 天）

- `bot/src/compaction.ts`（diy1）与 `entity-runtime/src/compaction.ts`（diy2）收敛到同一个 `Compactor` 接口 + 同一个 `Fold`
- 差异只剩「消息模型适配」（`ChatMessage` ↔ `TranscriptEntry`）
- diy-app 的 `local-agent.summarize` 也走同一入口，不再自己拼 prompt

**验收**：两边对同一段历史，产出等价的 Fold（单测用同一份 fixture 跑两遍比对）。

### 阶段 3 · 概念拆分（2 天）

- A（工具结果裁剪）改名为 `clip`，从 `CompactPolicy` / `CompactEvent` 里拆出去
- `CompactEvent` 只剩 B+C 的字段
- UI 面板分两块：「裁剪」与「压缩」

**验收**：`rg "policy.summary"` 只剩一处语义；`AutoCompactConfigSchema` 里不再有两个 summary。

---

## 7.5 请求可见化：压缩这次 LLM 请求该怎么表达

问题（用户 2026-11-30）：「点击压缩就是发了一条新请求，能不能在会话里看到它？」——现在压缩只在状态栏闪一下。

### 对照 opencode（`packages/core/src/session/compaction.ts`）

```ts
/** A summary run off the critical path: it covers only `messages`, streams no deltas, and bills into `usage`. */
```

- **请求**：一次独立 LLM 调用，只喂「要丢掉的那段 + 摘要指令」，不流式、不占 turn，但记账到 usage
- **结果**：一条 session message（`type: "compaction"`），带 `metadata.keepID`（保留到哪条 = 源范围）
- **状态**：`CompactionRunning`（running）→ `completed` + `summary`

关键判断：**它的落点是「一条消息」，不是「一个轮」**。摘要天然是「离线算一次」，塞进对话轮要发明一堆特例（输入不是房间消息、自动压缩不能等轮）。

### diy 缺的只是「可见化」，不是请求本身

| 环节 | opencode | diy 现在 |
|---|---|---|
| 摘要请求 | 一次 LLM 调用（记账/可失败） | 已有（`createSummaryCompactor` 里 `generateText`） |
| 请求可见 | 一条 compaction 消息 | 只有状态栏一闪 + 日志 |
| 源范围 | `metadata.keepID` | #682 补了 `retainedFromSeq/turnFrom/turnTo`（在会话日志里，不在消息上） |
| 结果可见 | 消息带 summary | #700 落一条 notice（一句话，不带正文） |

### 三档方案

| 档 | 做什么 | 代价 | 风险 |
|---|---|---|---|
| **A** | 压缩在会话里表现成「发起 + 结果」两条 notice（`⟳ 发起摘要请求（丢弃 3776 / 保留 776，保留侧 seq 41230 起）` → `✎ 摘要已生成（1832 字）· 折叠 3000 条 · 8.0s`，失败写原因） | 半天，纯表达层 | 无（notice 不进上下文） |
| **B** | 摘要正文作为一条真正的 assistant 消息（`type: 'compaction'`，带 `keepID`），对齐 opencode | 1~2 天 | 要扩 `Item` 类型；必须保证不进 bot 上下文；重放顺序要稳 |
| **C** | 压缩 = 一个特殊 turn（`delivery.mode: 'compaction'`），手动入队一轮，自动仍走后台 | 2~3 天 | turn 机制假设「输入是房间消息」；自动/手动两条路径并存；中断语义要重定义 |

**建议**：A 先做（解决「不知道发生啥」）；B 看「摘要正文要不要给人看」——如果只是排查，A 的两条 + 会话日志里可点开就够；C 不做（diy 的 `session.compact()` 已经在这条链路上，缺的只是可见事件）。

## 8. 明确不做

- **不换判据**：`select-kept-boundary` 的切点逻辑不动（它是对的，且有测试）
- **不做压缩版本化 / 撤销**（diy1 有 `undo`，但 diy2 目前没有这个需求；Fold 结构留了 `id`，将来要加不用改结构）
- **不动 diy1 的 `compact.jsonl`**：它存的是「被裁原文」，与 Fold 不是一件事

---

## 9. 验收标准（整条链路）

1. 任意一次折叠后，能回答三个问题：**盖到哪（fromTurn/toTurn）、丢了多少（dropped）、摘要是否降级（degraded）**
2. 重启后 answer 与重启前一致（`applyPriorBoundary` 式重建）
3. 摘要失败一定在 `events` + 日志里各留一条
4. `summary.turns` 与实际覆盖轮数一致

---

## 10. 附：本文数据的复现命令

```bash
# 压缩历史（次数 / dropped 累计 / 有多少次只丢 1 条）
python3 - <<'EOF'
import glob,json
rows=[]
for p in sorted(glob.glob('/Users/ccc/.diy2/log/app/*.log')):
    for line in open(p,encoding='utf-8',errors='replace'):
        line=line.strip()
        if not line.startswith('{'): continue
        try: r=json.loads(line)
        except Exception: continue
        if '压缩' in r.get('msg','') and 'mwlxxv3u' in r.get('msg',''): rows.append(r)
print('次数', len(rows), '| dropped 累计', sum(r['data'].get('dropped',0) for r in rows),
      '| dropped=1', sum(1 for r in rows if r['data'].get('dropped',0)==1))
EOF

# 会话里摘要到底在不在、有没有 turn
python3 -c "
import json
d=json.loads(open('/Users/ccc/.diy2/sessions/task-mwlxxv3u__bot-mwh80b5n.jsonl').read().strip().split('\n')[-1])
es=d['entries']; notes=[e for e in es if e.get('origin')=='note']
print('collapsed',d.get('collapsed'),'entries',len(es),'note',len(notes),
      '带 turn', sum(1 for e in es if e.get('turn')))
print(notes[0]['message']['content'][:120] if notes else '无')
"

# 压缩事件有没有落盘
sqlite3 ~/.diy2/diy2.db "select count(*) from events where event like '%compact%';"
```
