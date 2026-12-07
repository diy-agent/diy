# 工作流状态收敛：一个事实一处产生

> 状态：草稿（2026-12-03）。
>
> 2026-12-03。起因：用户看到横幅「卡住（1）w1 · review 超时」但工件卡片显示「已完成」，
> 问「是不是状态机太复杂、多状态的乘数导致混乱，有没有完整方案」。
>
> 结论先说：**不是状态太多，是同一个事实有多个读法、派生规则有多份实现。**
> 修法不是删状态，是把「当前状态」收成一个纯函数、所有界面读它；历史事实保持
> append-only，两者别再混着用。

## 1. 这次的现场

`wf-mx7hq0e1kpmm` 的 `step_runs`（按时间）：

| 时间 | 节点 | 状态 | 备注 |
|---|---|---|---|
| 21:31 | dev | completed | |
| 21:37 | review | **failed** | 超时（5 分钟没有收尾） |
| 21:43 | review | completed | 用户点「继续」后补跑 |
| 21:49 | review | completed | |

- 卡片读「该单元**最后一条**」→ completed ✓
- 横幅读「stepRuns 里**有没有** failed」→ 21:37 那条永远命中 ✗
- run 主体早已 `completed`，但横幅完全不看它

两个读法两个答案，画面自相矛盾。**一条历史记录被当成了当前状态。**

## 2. 现在有几层状态

| # | 状态 | 取值 | 谁写 | 谁读 |
|---|---|---|---|---|
| 1 | `workflow_runs.status` | running / paused / blocked / completed / cancelled | workflow.ts（tick / pause / stop / 看门狗 / onStepReport） | 状态胶囊、卡片 |
| 2 | `step_runs.status` | queued / running / waiting / completed / failed | 同上 + approve | 卡片、横幅、详情抽屉 |
| 3 | 单元状态（**派生**） | queued / running / completed / failed / cancelled | 无（算出来的） | 卡片 |
| 4 | `room_status.status` | active / paused / stopped | workflow 调 `setRoomStatus` | recover（重启续跑） |
| 5 | `room.data.status` | 等于 #1 | `updateRoomData` | 侧栏、导航 |
| 6 | `deliveries.state` | pending / working / delivered / failed / cancelled | actor 投递 | 排队数、未送达 |

六层里 #4 是容器属性（2026-12-03 刚分出来，对）；#5 是 #1 的投影（**冗余但便宜**，用于不查库就能画）；
真正的问题是 #1 / #2 / #3 三者的关系没定义清楚。

## 3. 乘数从哪来（三个具体矛盾）

**矛盾 A：历史 vs 当前。** `step_runs` 是 append-only 的（要留执行史），
但界面拿它当「当前状态」用 —— 任何一次失败都永久可见，任何一次成功都会盖掉失败。
没有「这条记录还有效吗」的概念。

**矛盾 B：派生规则两份。** 单元状态在前端 `unitsOf()` 算一遍、在后端 `nextUnitAction()`
又算一遍（「这个单元该不该跑下一步」）。规则同源但代码不同处，改一处忘另一处。

**矛盾 C：终态不冻结。** run 到了 completed / cancelled，`step_runs` 里的历史失败仍然
能点亮横幅、仍能被「重试」。终态没有「之后只读」的约束。

## 4. 方案：三步，从便宜到彻底

### 第一步（已做，2026-12-03）

- 「卡住」判据收成 `blockedOf()`（`workflowRun.ts`）：同一 (单元, 节点) 只看最新一条，
  run 终态时一律返回空。界面不再自己 `filter`。
- 5 条不变式测试钉住（`workflow-blocked.test.ts`）。

### 第二步：`stateOf()` 成为唯一的派生入口

一个纯函数，输入 `(run, stepRuns)`，输出界面要的一切：

```ts
interface RunState {
    phase: 'running' | 'paused' | 'blocked' | 'completed' | 'cancelled';
    units: Array<{ id; lane; state: 'queued'|'running'|'completed'|'failed'; verdict; stepRunId? }>;
    blocked: BlockedItem[];
    current: { nodeId: string; unitId: string | null } | null;
}
```

- 前端 `unitsOf` / 横幅 / 计数全部改读 `stateOf()`；
- 后端 `nextUnitAction` 也建立在同一份「单元 × 节点 → 最新记录」的索引上
  （现在它自己 filter `stepRuns`）；
- **一份实现，两处消费**。放 `pkgs.ts/agent/entity-runtime/src/workflow-engine.ts`（已有纯函数）或
  单独 `workflow-state.ts`，`entity-runtime` 与 `apps/diy2` 都能 import。

判据要么可测、要么不存在：`stateOf` 是纯函数，每条规则都能写一条 case。

### 第三步：终态冻结 + 词表收敛

- run 进 completed / cancelled 后：
  - 横幅、重试、丢弃、审批**一律不可用**（按钮消失，不是点了没反应）；
  - `step_runs` 只读（历史照留）。
- 状态词表对齐业界（u34）：
  - run：running / paused / **blocked（等人）** / completed / **failed**（补）/ **cancelled**
  - 「停止」改叫「取消」（`cancelled`），界面文案跟上
  - stepRun：queued / running / waiting（等人审批）/ completed / failed

## 5. 不变式清单（每条都要有测试）

1. run 终态 ⇒ `blockedOf` 为空、重试/审批不可用
2. 同一 (单元, 节点) 最新 completed ⇒ 不算卡住
3. 同一 (单元, 节点) 最新 failed ⇒ 卡住，且带原因
4. 单元的展示状态 = 该单元**所有节点里最新的那条**（与卡片一致）
5. `stateOf` 对同一份输入是幂等的（前端轮询不会因为重复调用改变结论）
6. 后端 `nextUnitAction` 与 `stateOf.units` 对同一份数据给出一致的「下一步」

## 6. 不做什么

- **不删 step_runs 历史**：执行史是排查的唯一出处（「谁、哪一步、为什么失败」）。
- **不引入状态机库**（xstate 等）：状态与迁移是清楚的，缺的是「一个读法」，不是迁移图。
- **不做状态事件溯源重放**：append-only 已经在做这件事，重放只会把「当前」又变成一份派生，
  多一层同样的风险。

## 7. 判断「收敛好了」的标志

- 界面里没有任何 `.filter(status === 'failed')` 这类**跨记录**判断（全部走 `stateOf`）；
- 用户不再需要通过刷新页面验证状态对不对；
- 每加一条状态规则，必须先加一条不变式测试 —— 否则它会以 bug 的形式回来。

## 附：这次修了什么

- `blockedOf()` 抽出，横幅改读它（同源、终态清空）
- 历史教训：**「有没有失败」和「现在是否卡住」是两个问题**，
  前者的答案是历史，后者必须按「最新一条」算。
