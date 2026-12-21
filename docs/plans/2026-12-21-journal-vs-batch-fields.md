# 任务日志（journal）与批次字段：职责盘点与收敛方案

> 状态：草稿（2026-12-21，批 13 / u42）· 等用户拍板后再动代码。
> 起因：用户「我还考虑删掉任务日志，现在任务日志和批次的各种字段有点重复职责了，你设计一下，看怎么弄」。

## 一、现状：两套东西各是什么

### 1. 任务日志 `journal`（任务级、append-only）

- 表 `work_journal`：`seq / chat_id / at / kind / text / requirement / search_text`
- `kind` 五种：`decision`（定了什么）/ `pitfall`（踩坑）/ `review`（评审结论）/ `progress`（里程碑）/ `learn`（学到什么）
- 写入：`journal` 工具（bot）→ `appendJournal` → 同时追写 `<任务目录>/journal.jsonl`
- 读侧：`vars.journal`（最近 24 条进上下文）/ `journal.list` RPC / 需求详情「决策 / 其它日志」（按 `requirement` 过滤）/ history 检索（FTS 索引 `work_journal_fts`）
- 形状：**事件句**（发生过什么），追加不改、跨批、可挂某条 requirement

### 2. 批次字段 `work_batches`（批级、覆盖式当前值）

<!-- numbers-ok: 实测快照（表 work_batches，2026-12-21 只读查库） -->
| 字段 | 是什么 | 390 批里有多少非空 |
|---|---|---|
| `title` | 这批一句话 | — |
| `requirements` | 这批哪几条需求（有序） | — |
| `plan` | 这一批怎么做 | 147（38%） |
| `todos` | 整批统一的勾 | 167（43%） |
| `accept` | 验收场景（怎么做才算过） | 49（13%） |
| `invariant` | 跨条硬约束 | 16（4%） |
| `git` | worktree / 分支 / PR | — |
| `memo` | bot 的记事本（**防压缩忘事**） | 143（37%） |
| `notes` | 人的意见（批注） | — |

### 3. 生产库用量（2026-12-21 只读查库）

<!-- numbers-ok: 实测快照（表 work_journal / work_batches，2026-12-21 只读查库） -->
- `work_journal`：2385 条 / 113 个房间；`progress` 1025 · `decision` 442 · `pitfall` 415 · `review` 308 · `learn` 195；42%（996 条）挂在某条 requirement 上。
- `work_batches`：390 批；plan 147 / memo 143 / todos 167 / accept 49 / invariant 16。

## 二、重叠在哪（按严重度）

| # | 重叠 | 说明 | 归属建议 |
|---|---|---|---|
| 1 | **`memo` ↔ `journal`（progress / decision）** | 都是 bot 写给自己的「进度、卡点、下一步」。memo 是覆盖式当前值，journal 是追加式事件 —— 同一件事写两处、两份迟早不一致 | 删 `memo` |
| 2 | `plan` ↔ `journal`（decision） | plan 是「这批怎么做」的当前版本，decision 是历史决定。改主意时 plan 改、decision 追加，两边各自成立但读的人要拼两处 | 都留，口径写死：**当前计划进 plan；为什么改/定了什么进 journal** |
| 3 | `accept` / `invariant` ↔ `journal`（review） | 验收口径现在 49 / 16 批填了；review 里也常有验收结论 | 都留：accept/invariant 是**事前**口径（批上），review 是**事后**结论（journal） |
| 4 | `journal.progress` ↔ 需求 `done` / 批状态 | 「做完了」已经由需求打勾 + 批派生态表达；progress 只该写「里程碑 / 卡在哪」这一句，否则是流水账 | journal 保留，描述收紧（只写一条事件句） |

**结论**：真正纯重复的只有 **`memo`**。journal 与 plan/accept/invariant 是「事件 vs 当前值」的关系，不是重复。

## 三、两套东西该各管什么（建议口径）

| 层 | 回答的问题 | 形状 | 谁写 |
|---|---|---|---|
| requirement | **要什么**（可验收的产出） | 一条一句 | 人给，bot 落条目 |
| 批字段 plan / todos / accept / invariant / git | **现在这批怎么干**（当前生效的计划与约束） | 覆盖式当前值 | bot |
| 批 `notes` | **人哪里不满意** | 批注流 | 人写、bot 盖章 |
| journal | **发生过什么 / 定了什么 / 踩过什么坑**（跨批、可挂 requirement） | append-only 事件句 | bot |

交界规则一句话：**当前还在生效的 → 批字段；发生过的事实 → journal。**

## 四、可选方案

### 方案 A（推荐）：删 `memo`，journal 保留并收窄用法

- 删 `work_batches.memo` 列（迁移）；`batch` 工具去掉 `memo` 参数（描述指路 `journal`）；`vars.batches` / `BatchCard` 内部记录去掉记事本；文档同步。
- journal 保留：删掉它会丢 2385 条跨批历史、FTS 检索入口、需求详情的决策列表，以及压缩后找回状态的主要凭据。
- `journal` 工具描述收紧：progress 只写里程碑 / 卡点一句话；一次性计划改主意写 decision。
- 代价：小（一处迁移 + 工具/UI/上下文去掉一个字段）。

### 方案 B（用户原话方向）：删 journal，把内容并进批

- 要搬的：decision/pitfall/review/learn 挂到批上（需做 `batch` 的「日志/事件」字段，append-only JSON 数组）；进度类并进 todos/status。
- 会丢的：跨批任务级历史（未归属批的条目）、`vars.journal` 的长期记忆、FTS 检索、history 的 journal 源、需求详情决策列表的现成过滤。
- 代价：大；且「任务还没有批」时（刚接任务 / 收尾）事件没地方落，必须再造一个任务级事件字段 —— 等于换个名字把 journal 造回来。

### 方案 C：合并成「批级事件流」，批字段只留当前值

- 每批自带 events（append-only）；任务级另保留一条「无批事件」。变成两套事件表，复杂度最高。
- 不建议。

## 五、推荐

**方案 A**：删 `memo`；journal 不动（只收描述口径）；其他批字段（plan / todos / accept / invariant / git / notes）全部保留。

若要继续收敛，可选的第二步（这次不做）：把 `accept` / `invariant` 提到所有批共享的「任务级约定」—— 但现状 13% / 4% 使用率，暂不值得动结构。

## 六、落地清单（方案 A，拍板后执行）

1. 迁移：`ALTER TABLE work_batches DROP COLUMN memo`（幂等）。
2. `work/store.ts`：`BatchRecord` / `BatchInput` / 读写 SQL 去掉 `memo`；`batch` 工具去掉 memo 参数。
3. 上下文：`requirementsContextText` / `vars.batches` 不再输出 `memo`。
4. UI：`BatchCard` 内部记录的「记事本」项删掉；transport 类型去 memo。
5. 文档：`.diy/knowledge/rule/requirements.md` 同步（批字段表 + journal 口径）。
6. 测试：gateway / batch 工具 / 界面列表相关断言改掉 memo。
