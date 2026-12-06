# 工作流领域模型（简化版 · 2026-12-01）

> 状态：草稿（2026-12-01）。注：2026-12-04 拆合已去掉，本文 §3 的「整批 / 逐项」两段作废。
>
> 草稿档（2026-12-01）· 只活在工作区/分支，定稿前不当口径用。
> 版本说明：本文是第五轮讨论后的**简化版**，替换了上一版（含 Instance/Execution 分层 + unit pipeline）。
> 被删掉的部分不是错的，是**暂不做**——原因见 §7「暂不做清单」。

## 0. 一句话

**一条主流程，没有子流。Fan-out = 一个节点产出多个工作单元；后续节点按单元分批处理；聚合等全部单元通过。**
调度器每次 tick 用纯函数推导「每个单元下一步该去哪个节点」，状态全在 StepRun 历史里。

## 1. 四个核心对象（加两张表）

```
WorkflowRun（一次激发 · 一条主流程）
  cursor          主流程位置（run-level 节点的进度）
  stepRuns[]      StepRun
  workSets[]      WorkSet

StepRun（执行事实 · 状态的唯一权威）
  id, nodeId, unitId?
  status: queued | running | waiting | done | failed
  inputs, attempts: AgentRun[]
  output: { value?, artifacts? }

WorkSet（动态集合 · 只在 fan-out 时出现）
  producer: plan 节点 id
  status: open | sealed
  items: WorkUnit[]

WorkUnit（工作身份 · 不存状态）
  id, description, dependencies
```

**WorkUnit 没有 status**。它的「当前位置」= 最新一条 StepRun 的 `nodeId`（投影，不是存储）。
**Attempts 只在 StepRun 里**（AgentRun 列表）。重试 = 同 StepRun 新 AgentRun；打回 = 新 StepRun。

## 2. 节点：两种执行范围，不是两套流程

| 字段 | 值 | 说明 |
|---|---|---|
| `kind` | `plan` / `exec` / `hold` / `action` | plan 是唯一能创建 WorkSet 的角色 |
| `scope` | `run` / `unit` | run = 整个运行执行一次；unit = 对每个符合条件的单元各执行一次 |

| 节点 | kind | scope |
|---|---|---|
| Plan | plan | run |
| Development | exec | unit |
| Review | exec | unit |
| Integration / 聚合审批 | exec（输入需要 workset.allPassed） | run |
| 人工审批 | hold | run 或 unit |
| CI / 发布 | action | run |

**没有 `join` 这个 kind**：聚合就是「run-scope 节点 + 输入依赖 workset.allPassed」。

## 3. 调度：tick 是纯函数

```
tick(run):
  ws = run.workSets.last
  for unit in ws.items:
      node = nextNodeOf(unit)
      if node.scope == 'unit' and 该 unit 在 node 上无 running StepRun:
          if node.inputs 齐了: 创建 StepRun（unitId=unit.id）并执行
  for node in run.template.nodes where node.scope == 'run':
      if 未执行过 and node.inputs 齐了:
          创建 StepRun 并执行
```

**`nextNodeOf(unit)`**（唯一需要说清的推导规则）：

```
取该 unit 最新一条 StepRun：
  未终结（queued/running/waiting） → 停在该节点（等）
  outcome = reject                → 走该节点的 reject 边
  否则                             → 走默认边
```

tick 幂等：重复跑不会重复创建（「已有 running StepRun」拦住）。这同时解决重启恢复——状态全在 StepRun 历史里。

## 4. 结果语义：reject 与 failed 必须分开

| output | 含义 | 后果 |
|---|---|---|
| `{ value: { verdict: 'pass' } }` | 通过 | 单元走默认边 |
| `{ value: { verdict: 'reject' } }` | 没通过，回去改 | **新 StepRun 回到 reject 边指向的上游节点**；其他单元不受影响 |
| `{ value: { route: 'x' } }` | 条件路由 | 走名为 x 的边 |
| `failed`（StepRun.status） | 模型/执行失败、超限 | 该单元卡住 → barrier 永远等不到 → **run 进 paused** 等人 |

reject 是控制流，不是失败；failed 是失败，不是控制流。混用会出现「无限重试烧钱」或「永远等不齐」。

## 5. 聚合审批 = barrier

run-scope 节点的 `inputs` 里声明 `workset.allPassed`：

```
workset.allPassed = 每个 unit 的「当前 StepRun」都是成功终态（verdict=pass）
```

- 有 unit 还在跑/等待 → barrier 等（不启动，也不报错）
- 有 unit failed → barrier 永远等不到 → run paused 等人
- 全部 pass → 启动聚合节点

这是 `all` policy 的唯一形态。**quorum / allow-failed 暂不做**（见 §7）。

## 6. 与现有 demo 的映射（dev → review）

| 现在（已跑通） | 新模型 |
|---|---|
| `workflow_runs`：cursor + steps + step_bots | `WorkflowRun` + `stepRuns` |
| `submit_step_result(verdict)` | `StepRun.output.value` |
| `advanceRun(run, verdict)` 改 cursor | `tick()`：对每个 unit 推导下一步（run 级节点看 barrier） |
| dev / review 是主流程步骤 | dev / review 是 `scope=unit` 的节点，对每个单元各执行一次 |
| 简单流程（无拆分） | **1 个单元（unitId 为空）**，tick 退化为「cursor 顺序推进」——与现在等价 |

结论：**现有 dev→review 语义一行不改**，它 = 只有 1 个单元的特例。

## 7. 暂不做清单（有意为之，不是遗漏）

| 被删掉的东西 | 为什么不做 | 什么条件下才做 |
|---|---|---|
| `WorkSet.pipeline`（单元级子流程） | 节点级调度已经够了；W1/W2 各自走 dev→review 不需要子流 | 某单元需要完全不同的流程时（A 走 dev→review、B 走 research→draft→review） |
| `WorkflowInstance` / `WorkflowExecution` 分层 | 现在没有「长期实例持续收事件」的真实需求 | 邮件/issue 这类持续事件源真上线时 |
| `policy: quorum / allow-failed` | 部分成功的调度语义（剩下的是取消还是继续）还没定 | 真出现「部分成功也要放行」的场景 |
| `AgentRun` 独立成表 | attempts 记在 StepRun 的 JSON 字段里够用 | 需要按执行查成本/重试统计时 |
| 输入作用域（`run.* / step.* / unit.* / workset.*`）的完整实现 | 第一版先只支持 `unit.*` 和 `workset.allPassed` | 节点间数据依赖变复杂时 |

## 8. 20 条缺陷（DeepSeek 第一轮）在新模型里的归属

| 原缺陷 | 新模型里的位置 |
|---|---|
| D1 / D2 拆分数量与封闭 | `WorkSet.status: open→sealed`（seal 是生产者行为结束的信号） |
| D3 汇合语义 | barrier（workset.allPassed）；quorum 暂不做 |
| D4 组内类型混杂 | 节点 inputs 声明 + output schema 校验 |
| D5 重试身份 | StepRun.attempts（AgentRun），WorkUnit 不记 |
| D6 / D12 回退污染 | reject = 新 StepRun（只影响该 unit）；不需 generation |
| D7 幂等 | trigger 的幂等键（入口层，不是模型层） |
| D8 顺序推送 | `maxConcurrent`（执行器）+ 同一节点可在多个 unit 上分别跑 |
| D9 人审卡队列 | `waiting` 是 StepRun 状态，不阻塞其他 unit 的 tick |
| D10 无超时 | StepRun 的 deadline + 心跳；超期 failed |
| D11 条件分支 | `output.value.route` → 按边名找边 |
| D13 环 | tick 的推导只有「最新 StepRun」，天然不会重复入环（除非模板有环，静态校验拒绝） |
| D14 爆炸 | `maxWorkUnits` / `maxDepth`，超限 paused |
| D15 事件重复 | 入口幂等键 |
| D16 归属 | `WorkflowRun.origin` |
| D17 触发后对话 | 不进当前 run |
| D18 大工件 | `inputs` 里只存 ArtifactRef（uri + checksum） |
| D19 成本 | AgentRun 记 usage，按 StepRun 汇总 |
| D20 完成判定 | 所有单元当前 StepRun 成功 + 所有 run-scope 节点执行完 |

## 9. 待拍板（简化后只剩两个）

1. **tick 的触发方式**：事件驱动（有 StepRun 结束就 tick）还是定时 tick（比如 5 秒）？
   - 事件驱动响应快，但需要接所有结束路径；定时 tick 简单、幂等、够用。我倾向定时 + 结束事件双保险。
2. **一个单元能不能同时对同一节点有两条 StepRun**（比如 Dev 跑两次没结束）？
   - 建议：不能（tick 的「无 running StepRun」条件天然拦住），但如果人手动重跑需要例外。

## 10. 附：五轮讨论的取舍记录

- DeepSeek 第一轮：20 条缺陷（D1-D20）——保留为测试场景清单；Token/Group/Slot/Generation 不做核心对象。
- ChatGPT 第二轮：分层（数据/工作/执行）+ WorkSet{open|sealed} + Retry≠Replan + 保留 cursor。
- ChatGPT 第三轮：StepRun 为状态权威、WorkUnit 由轨迹归纳、输入用作用域、输出分 value/artifact。
- ChatGPT 第四轮：Instance / Execution 分层（**本版暂不做**，见 §7）。
- ChatGPT 第五轮：一条主流程 + 节点 scope（run/unit）+ 打回=新 StepRun + barrier——**本版采用**。
- 本 session 补的：`nextNodeOf` 投影函数（让「自动调度」可解释）、reject/failed 分离、`join` 不单列 kind、tick 幂等。
