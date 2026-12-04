---
desc: diy2 的工作流（模板 / 运行 / 工作项 / 推进 / 两个启动入口）
updated: 2026-12-04
---

## 模型

**一个模板 = 有序节点列表；每个节点对「每个工作项」执行一次**（2026-12-04 去掉拆合）。模板能力只有 `tools` / `approval`（`split` / `join` 已退役，旧模板里的这两个字段加载时被忽略）。内置模板只有 `dev-review`（dev → review）。

一次运行 = `workflow_runs` 一行：`template_snapshot`（启动那一刻的节点）、`step_bots`（节点 → bot）、`items`（工作项，**平铺**，`w1..wN`）、`cursor`（最近启动的节点）、`round`（打回次数）、`status`。每个「工作项 × 节点」的一次执行 = `step_runs` 一行（append-only）。

## 推进

`apps/diy2/server/workflow.ts` 的 `tick` 是唯一推进器：找第一个「前面都通过、自己还没有记录」的 (工作项, 节点) → 落一条 running 的 step_runs → 以该节点 bot 的身份发提示词。节点 bot 的结局必须走 `submit_step_result` 工具（结构化：verdict=pass/reject）；一轮结束没交 → 判 failed、run 进 blocked（等人裁决：重试 / 丢弃该项 / 取消）。

- 打回（reject）是**控制流**：该工作项回第一个节点，`round` +1；`round ≥ 20` → run `paused`（熔断，实测算过一次 2138 轮烧钱）。
- 所有工作项的所有节点都 pass → `completed`。
- **长轮不判死**：running 记录的「5 分钟没更新」只在**房间不 busy** 时才判 failed；房间有 bot 在跑就续命（2026-12-04 修，之前 dev 改代码超过 5 分钟必被误杀）。
- 状态只由 `snapshotOf()`（`server/workflow-state.ts`）派生，UI 只渲染：单元状态 = 该工作项最后一条执行；进 Done = 每个节点最新一条都是 completed+pass；卡住 = 某 (工作项, 节点) 最新一条 failed 且 run 非终态。

## 两个启动入口

1. **人**：任务房发 `/workflow/<模板 id> <需求>`，**多行 = 多个工作项**。
2. **bot**（2026-12-04）：任务房的 bot 有 `start_workflow` 工具 —— 参数：`title`（短标题 ≤20 字，列表展示用，必填）+ `summary`（总目标，必填，会进每一步提示词）+ `templateId`（**必填，人拍板** —— 模板决定跑哪些节点、谁来做，bot 不猜，人没指定就先问）+ `units[{title, instruction}]`。典型流程：人跟 bot 讨论清楚 → bot 给拆解方案（含推荐模板）→ 人拍板「按这个开始，用 dev-review」→ 一次工具调用把工作拆成 2~4 个单元并起跑，返回 `/workflow/<runId>` 链接。工作流房 / 项目房**没有**这个工具（不能嵌套、没有任务归属）。

## units 与「需求」的关系

**不是一一对应**。需求 = 人希望做到什么（可一次给多条、也可分几次给、还可修订）；工作单元 = 这一次批给执行者的实现批次（一次能独立验收的改动）。一个单元可以是「一个大需求拆出来的一段」，也可以「几条小需求合在一起做」；还没谈定的需求不进任何单元。所以：需求是上游约束，单元是本次的执行分期；每个单元的 instruction 要写清它推进什么、怎么算完，评审才有对照物。

两个入口都走 `workflowHost().start()`，复用判据 = 同模板 + 同一组工作项（instruction 拼起来的签名），重复点不会起第二个 run。启动时在发起房间留一张带链接的卡。
