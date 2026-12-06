# 摘要：工作流领域模型（简化版 · 2026-12-01）
来源：docs/plans/2026-12-01-workflow-domain.md

本版收敛为一条主流程、无子流：fan-out 就是一个 plan 节点产出动态单元集合（WorkSet），exec 节点以 `scope=unit` 对每个单元各跑一次，聚合节点靠 `workset.allPassed` 当 barrier 等全部通过。状态不写在单元上，StepRun 历史是唯一权威；tick 是纯函数，从每个单元最新一条 StepRun 推导下一步去哪个节点，故幂等。`reject`（控制流，开新 StepRun 回上游）与 `failed`（执行失败/超时，令 run paused 等人）严格分开。现有 dev→review 是「只有 1 个单元」的特例，语义不改。

- **WorkflowRun**：一次激发 = 一条主流程，持 cursor、`stepRuns[]`、`workSets[]`。
- **StepRun**：执行事实与状态唯一权威（queued/running/waiting/done/failed），挂 inputs、attempts（AgentRun 列表）与 output(value/artifacts)；重试 = 同 StepRun 新 AgentRun，打回 = 新 StepRun。
- **WorkSet / WorkUnit**：WorkSet 由 plan 节点产出并 `open→sealed`，items 是 WorkUnit；WorkUnit 只存身份（id/description/dependencies），不存 status，位置由最新 StepRun 投影出来。
- **节点**：只有 `kind`（plan/exec/hold/action）+ `scope`（run/unit）两个字段，无 `join`——聚合 = run-scope 节点 + inputs 依赖 `workset.allPassed`。
- **结果语义**：`verdict=pass` 走默认边、`reject` 走 reject 边开新 StepRun、`route` 条件路由、`status=failed` 卡住该单元并使 run paused 等人。
