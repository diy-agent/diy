# docs/plans 最近三个文档 · 一句话摘要

> 本文件是 **w1**（清单与判据 + 骨架）的产出，**w2** 填摘要、**w3** 做自查。
> 工作树根 `three-plans-summaries.md`，**一次性检索产物，不入库**。
> 当前 `git status` 为 `?? three-plans-summaries.md`（未跟踪、也未被 `.gitignore` 忽略）——「不入库」靠**不提交**保证，提交时勿用 `git add -A` 扫到它。

## 一、清单与判据

### 1. 「最近三个文档」怎么判（三条判据，按序生效）

| 序 | 判据 | 落地命令 |
|---|---|---|
| 范围 | 只算 `docs/plans/*.md` —— 排除 `docs/plans/demo/` 子目录与 `docs/plans/*.html`（实测存在 2 个 html：`2026-11-27-bot-domain-model.html`、`2026-11-28-bot-session-domain-diagram.html`，均不参与） | `ls docs/plans/*.md` |
| ① | **文件名日期**（`YYYY-MM-DD` 前缀）倒序 | `basename` 前 10 字符 |
| ② | 该文件**最后一次 git 提交时间**倒序 —— 同名日期的文件靠它分先后 | `git log -1 --date=iso --pretty='%ad' -- <path>` |
| ③ | **路径字典序升序** —— ①② 都相同时用于打破客观并列 | `LC_ALL=C sort` |

①②③ 依次比较，全序，结果唯一可复现。

### 2. 关键情况：一批同提交的并列项

`2026-11-30` 有 5 份 md，其中 **3 份 `workflow-*` 是同一个提交进来的**：

```
commit 204e000988b24c8ca09fb910769dfb6a786cdbc7
2026-12-01 13:52:21 +0800
```

⇒ 这 3 份在判据 ①（同为 11-30）与 ②（同为 12-01 13:52:21）上**客观完全并列**，谁「更近」没有事实依据，只能靠判据 ③ 打破。这是**规则的人工选择**，不是文档本身的属性 —— 记录在此以便复核。

③ 字典序实测排序（`LC_ALL=C`）：

```
2026-11-30-workflow-run-visibility-and-pause.md   ← 先（'r' < 'v'）
2026-11-30-workflow-v1-definition-and-styles.md
2026-11-30-workflow-v1-repeat-and-room.md
```

故并列组里取**前两份**。注意副作用：`workflow-run-visibility-and-pause.md`（内容上是「工作流跑起来之后」）因 `r` < `v` 排在 `workflow-v1-*` 之前 —— 与「v1 定义优先」的直觉相反，但规则如此、可复现。

### 3. 候选池的 last-commit 时间（正文用，评审可复核）

| 文件名 | last commit |
|---|---|
| 2026-12-01-workflow-domain.md | 2026-12-02 17:06:32 +0800 |
| 2026-11-30-workflow-v1-repeat-and-room.md | 2026-12-01 13:52:21 +0800 |
| 2026-11-30-workflow-v1-definition-and-styles.md | 2026-12-01 13:52:21 +0800 |
| 2026-11-30-workflow-run-visibility-and-pause.md | 2026-12-01 13:52:21 +0800 |
| 2026-11-30-otel-traces.md | 2026-11-30 22:45:22 +0800 |
| 2026-11-30-cost-backfill.md | 2026-11-30 16:25:11 +0800 |
| （文件名日期更早的 65 份均不进入前三维度，不再列） | — |

### 4. 最终三个路径（判据跑出的结果）

1. `docs/plans/2026-12-01-workflow-domain.md` — ① 12-01 唯一，直接第一
2. `docs/plans/2026-11-30-workflow-run-visibility-and-pause.md` — ①② 并列，③ 最小
3. `docs/plans/2026-11-30-workflow-v1-definition-and-styles.md` — ①② 并列，③ 次小

## 二、一句话摘要

### 1. `docs/plans/2026-12-01-workflow-domain.md`

- 摘要：工作流只留一条主流程（无子流）：fan-out 靠节点产出多个工作单元，按单元分批推进、聚合等全部通过；每 tick 用纯函数从 StepRun 历史推每单元下一步，reject 与 failed 分开。
- 出处：`2026-12-01-workflow-domain.md#0. 一句话`（+ `#3. 调度：tick 是纯函数`、`#4. 结果语义：reject 与 failed 必须分开`、`#5. 聚合审批 = barrier`）

### 2. `docs/plans/2026-11-30-workflow-run-visibility-and-pause.md`

- 摘要：工作流不是新容器，而是一串被系统连续触发的 turn：执行过程复用普通消息与 tool 卡，只需定「怎么投影」「谁触发下一轮」；暂停与终止只能落在 turn 边界。
- 出处：`2026-11-30-workflow-run-visibility-and-pause.md#0. 一句话`（+ `#1. 先把运行单位定清楚`、`#5.1 状态机`、`#5.2 三条硬规则`）

### 3. `docs/plans/2026-11-30-workflow-v1-definition-and-styles.md`

- 摘要：v1 把工作流拆成「定义（共享模板）」与「实例」，步骤即 bot（自动建同名 bot、1:1 session），跑在独立 workflow room，按「谁先谁后、可打回、不设上限」走，同一数据三种 UI 风格。
- 出处：`2026-11-30-workflow-v1-definition-and-styles.md#1. 两个概念，别混`（+ `#2. 步骤即 bot`、`#3. 独立 room + 特殊规则`、`#4. 三种 UI 风格`）

## 三、自查

- [x] 三份都有一句话摘要，每条 ≤60 汉字 —— 实测汉字数 **56 / 56 / 48**（`re.findall('[\u4e00-\u9fff]')` 计）
- [x] 每条附 `文件#小节` 出处，且该小节在原文中真实存在 —— 程序比对标题行：`#0. 一句话`×2、`#1. 两个概念，别混` 全部 OK
- [x] 按第一节判据重跑，仍得同样三个路径 —— ① `12-01` 仅 1 份独占第一；② 5 份 `11-30` 中 `cost-backfill`(11-30 16:25) / `otel-traces`(11-30 22:45) 更早，余下 3 份 `workflow-*` 同在 12-01 13:52:21 并列；③ `LC_ALL=C` 字典序 `run-visibility` < `v1-definition` < `v1-repeat` ⇒ 取前两份
- [x] 文件未进入 git 跟踪 —— `git status --short` 仍为 `?? three-plans-summaries.md`（不提交）

### 附加提示（给下一步）

- 本次总结的产物是**工作树根的 `three-plans-summaries.md`**，未改任何 `docs/` 源文件。
- 若认为「最近」应按 **mtime** 判：mtime 前三为 `2026-12-01-workflow-domain` / `2026-11-30-otel-traces` / `2026-11-30-cost-backfill`。但本仓大量文件的 mtime 是 checkout 时间（Dec 1 13:47 一批），易失真 —— 故采用文件名日期 + last-commit 的判据。
