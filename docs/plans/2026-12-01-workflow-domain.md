# 工作流领域模型（四轮讨论收敛）

> 草稿档（2026-12-01）· 只活在工作区/分支，定稿前不当口径用。
> 来源：三轮外部评审（DeepSeek 20 缺陷分析 / ChatGPT 分层 / ChatGPT 状态权威 / ChatGPT 长期实例）+ 本 session 的实现验证。
> 本文只定**模型**，不定实现顺序；「待拍板」一节的问题需要用户先答。

## 0. 结论速览

1. **不做 Token 流模型**：Token 同时承担数据/工作项/执行/集合/身份，是复杂性的来源。分层替代。
2. **保留 Cursor**：主流程位置继续用游标表达，不推翻现有实现。
3. **动态拆分只发生在「集合」上**：`WorkSet` 管成员与封闭，简单任务不建它。
4. **执行状态的权威只有一处**：`StepRun`；`WorkUnit` 不存状态，由执行轨迹归纳。
5. **长期运行 = Instance 层**：一次性与长期是同一个模型的两个参数，不是两套系统。

## 1. 分层模型

```
WorkflowTemplate（定义，共享）
  nodes: StepDef[]
  edges
      │
      ▼
WorkflowInstance（长期宿主，不持执行状态）
  id, templateId
  trigger     订阅哪个事件源（chat / issue / cron / email / goal）
  inbox       事件队列（幂等键去重；暂停时只停消费）
  maxConcurrent
      │
      ├── WorkflowExecution（一次事件的处理）
      │     event（幂等键 + origin）
      │     cursor           主流程位置
      │     stepRuns[]
      │     workSets[]
      │
      ├── WorkflowExecution
      └── ...
```

### 1.1 StepRun（执行状态的唯一权威）

| 字段 | 说明 |
|---|---|
| `nodeId` | 主流程节点（或 unit 级 pipeline 的节点） |
| `unitId?` | 绑定的 WorkUnit；简单流程为空 |
| `status` | `queued / running / waiting / done / failed` |
| `attempts` | `AgentRun[]` —— 模型重试/超时重试都记在这里 |
| `output` | `{ value, artifacts }`：value 是控制面（verdict/route/答案），artifacts 是 ArtifactRef 列表 |

**重试与打回的区别**（这一条定了，attempts 就不会重复建模）：

| 事件 | 粒度 |
|---|---|
| 模型报错 / 超时 / 重试 | 同一 StepRun 的新 AgentRun（attempts++） |
| 打回重做（review reject → 再 dev） | **新 StepRun**（节点重新执行一次） |
| Hold 等待后继续 | 同一 StepRun，状态 waiting → running |

### 1.2 WorkSet（动态集合，只在 fan-out 时出现）

| 字段 | 说明 |
|---|---|
| `producer` | 哪个 `plan` 节点产出的（只有 plan 节点能创建） |
| `status` | `open / sealed`（seal 是生产者行为结束的信号，expected 只是派生） |
| `pipeline` | **unit 级步骤序列**（如 `[dev, review]`）——每个 unit 沿它独立推进 |
| `policy` | `all / settled`，带 `mayProceed(set)` / `shouldStop(set)` 两个判据 |
| `items` | `WorkUnit[]` |

### 1.3 WorkUnit（工作身份，不存状态）

`id / description / dependencies / input / artifacts`。当前状态由「该 unit 最新一条未终结的 StepRun，或最新的终态 StepRun」归纳得出。

### 1.4 ArtifactRef（数据）

`uri / mediaType / checksum? / metadata?`。大文件一律引用，不内嵌。

## 2. 节点 kind

| kind | 职责 | 能否创建 WorkSet |
|---|---|---|
| `exec` | 执行工作（单线，或 map over WorkSet 的 items） | 否 |
| `plan` | 创建 / 替换 WorkSet（唯一能创建成员的角色） | **是** |
| `join` | 等待 WorkSet 达成完成条件 | 否 |
| `hold` | 等用户输入 / 审批（不消耗模型） | 否 |
| `action` | 外部副作用（CI / 发布 / 邮件发送），结果结构化返回 | 否 |

`plan` 独占创建权，是为了堵住「任何节点都能追加成员，join 又不知道谁有权追加」这个洞。

## 3. 完成语义（policy）

第一版只做两种：

| policy | 成功条件 | 终止条件 |
|---|---|---|
| `all` | 所有成员 passed | 任一成员不可恢复失败（attempts 超限）→ **paused 等人**，不是 failed |
| `settled` | 所有成员进入终态（passed / failed） | 全部终态即放行 |

**下游读什么必须约定**：`workset.successfulUnits` / `workset.failedUnits` 两组，不能给一个混合列表让 integration 自己猜。

`quorum(n)` 后置：它牵扯「达到 quorum 后剩余成员取消还是继续」，那是调度问题，不是模型问题。

## 4. 输入 / 输出

### 输入作用域（运行期解析）

```
run.input            触发事件带来的输入
step.<nodeId>        某个节点的输出（多次执行时取最近一次）
unit.requirement     当前 StepRun 绑定的 WorkUnit 的字段
workset.successfulUnits / workset.failedUnits / workset.artifacts
```

找不到输入 → **失败并暂停**，不能静默给空值。

### 输出

`StepRun.output = { value, artifacts }`。node 定义里声明 `outputSchema`；现有的 `submit_step_result(verdict)` 就是 value 的一种，函数化出口不变，只是从「扁平 verdict」升级成「按 schema 的结构化返回」。

## 5. 回退与重新规划

| 行为 | 语义 |
|---|---|
| Retry（模型失败） | 同一 StepRun 新 AgentRun |
| Fix（review 打回） | 同一 WorkUnit，新 StepRun；旧 artifact 被新 artifact 替换（引用，不产生版本树） |
| Replan（重新拆分） | `plan` 节点产出新的 WorkSet（revision+1），旧 WorkSet 保留历史、标记 superseded；**join 只读当前有效 WorkSet** |

**Generation 不属于 WorkUnit 身份**，它属于「计划版本」，落在 WorkSet 的 revision 上。

## 6. DeepSeek 20 条缺陷在新模型里的归属

| 原缺陷 | 新模型里的位置 |
|---|---|
| D1 拆分数量运行时才知 | `WorkSet.sealed`（seal 是信号，expected 是派生） |
| D2 组无封闭信号 | 同上 |
| D3 汇合语义单一 | `policy: all / settled`（quorum 后置） |
| D4 组内类型混杂 | 输入作用域 + `outputSchema` 校验 |
| D5 重试身份 | StepRun.attempts（AgentRun），WorkUnit 不记 |
| D6 回退污染旧代 | Fix = 新 StepRun；Replan = 新 WorkSet revision |
| D7 幂等 | `WorkflowInstance.inbox` 的幂等键（trigger 层） |
| D8 顺序推送时长 | `maxConcurrent`（Instance）+ `pipeline` 内并发声明；执行器可先串行 |
| D9 人审卡队列 | `waiting` 是 StepRun 状态，不占执行槽 |
| D10 无超时 | `AgentRun.deadline` + 心跳；超期 failed 可重试 |
| D11 条件分支 | `StepRun.output.value.route` → 按边名找边 |
| D12 环导致自锁 | 环回到 plan 才允许（新 revision）；join 只认当前 revision |
| D13 join 依赖环 | 模板静态校验 + 运行期全局超时 |
| D14 拆分爆炸 | 模板：`maxWorkUnits` / `maxDepth`；超限 paused |
| D15 事件重复/更新 | Instance 的 trigger 策略：new / latest-wins / ignore-while-running |
| D16 Run 归属 | `WorkflowExecution.event.origin` |
| D17 触发后对话 | 不进当前 Execution；要改走 Replan（新 revision） |
| D18 大工件 | ArtifactRef（引用 + checksum） |
| D19 成本 | AgentRun 记 usage/cost；按 StepRun / WorkUnit 汇总 |
| D20 完成判定 | 所有 WorkSet sealed + 所有 StepRun 终态 + 无 running/waiting |

## 7. 与现有 demo 实现的最小演化

现状（2026-12-01 实现的 demo）：

```
workflow_runs：id / task_id / goal_id / template_id / steps / step_bots / cursor / round / status / room_id
推进：submit_step_result(verdict) → advanceRun → cursor/round/status
```

映射：

| 现在 | 新模型 | 动作 |
|---|---|---|
| `workflow_runs` 一行 | `WorkflowInstance`（1:1）+ `WorkflowExecution`（1:1） | 加一层表；旧行迁移成 1:1 |
| `goal_id` | `execution.event`（kind=goal） | goal 退化成触发源 |
| `cursor` | `execution.cursor` | 保留 |
| `round` | 当前 StepRun 的 attempts 计数 | 显示用，不再当状态机 |
| `steps`（有序数组） | `Template.nodes` + `edges` | 保留数组 = 链式边 |
| `step_bots` | `StepRun` 的执行者 | 保留 |
| `submit_step_result` | `StepRun.output.value` | 不改出口，扩展 schema |
| — | `WorkSet / WorkUnit / pipeline` | 新增（只在 fan-out 时出现） |
| — | `Instance.inbox / maxConcurrent` | 新增（长期模式才需要） |

**简单流程（现在的 dev→review）改动为零语义**：无 WorkSet、无 Instance 并发症、cursor 照旧推进。

## 8. 待拍板

1. **Instance 的调度**：事件到达立即建 Execution，还是进 inbox 等消费？暂停时是丢事件还是积压？（我倾向：进 inbox，暂停只停消费）
2. **N:1 聚合放哪**：入口只做「事件→Execution」（我倾向），还是入口支持批处理窗口？
3. **人审粒度**：审最终产物一个 value，还是审「整组」（hold 节点吃一个 WorkSet）？
4. **一次性/长期要不要真做成一个参数**：`maxExecutions=1` 算一次性，还是产品上分成两种实例类型？

## 9. 附：三轮评审的关键判断（原文留档）

- **DeepSeek 第一轮**：20 条缺陷（D1-D20）——保留为测试场景清单；`Token/Group/Slot/Generation` 不做核心对象。
- **ChatGPT 第二轮**：分层（数据/工作/执行/集合）+ `WorkSet{open|sealed}` + Retry≠Replan + Fan-in 不合成 token + 保留 cursor。
- **ChatGPT 第三轮**：StepRun 为状态权威、WorkUnit 由轨迹归纳、policy 只做 all/settled、输入用作用域、输出分 value/artifact。
- **ChatGPT 第四轮**：Instance / Execution 拆分（长期实例不持执行状态）+ Event≠WorkUnit 一对一 + 命名。

四个缺口是本 session 补的：**unit 流水线（WorkSet.pipeline）**、**StepRun×AgentRun 边界**、**policy 终止语义与下游读取**、**Instance 的 inbox/并发/幂等**。
