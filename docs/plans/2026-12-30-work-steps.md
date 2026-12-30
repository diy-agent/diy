# 动态步骤 work_steps（试验）—— 横向的、需求之外的流程保证

> 状态：草稿（2026-12-30，Work #283 试验；基于 281-work-model）

## 0. 结论

需求一句话两句话随时变，**不做 flow 模板/阶段机**；用一张很小的 `work_steps` 记录「还必须发生什么」：
每条步骤有 `type`（`do | wait`）+ `data`（type 私有）+ `after` + `due_at` + `rev` + `status`；
事件统一进 `work_events`（加可空 `step_id`）。扫描器只盯 `wait` 到期的步骤（nudge/escalate），**不认 flow**。

## 1. 数据模型（type + data）

### `work_steps`（公共列 11 个）

| 列 | 说明 |
|---|---|
| `work_id` + `id` | 复合主键；`id` 是 Work 内唯一可读 slug（如 `review` / `debate-r2`） |
| `title` | 人话：做什么 / 等什么 |
| `type` | 判别键：`do` / `wait` |
| `status` | `open` / `waiting` / `done` / `cancelled`（after 未满足保持 open，不设 blocked） |
| `after` | JSON 数组：前置 step id（全部 done/cancelled 才算满足） |
| `due_at` | 截止时刻（可空） |
| `rev` | 定义版本（改语义 ++；旧回执 stale） |
| `data` | JSON：type 私有字段，严格校验（未知键即错） |
| `created_at` / `updated_at` | |

`data` 分支：

```text
do:   { verify?: string, acceptBy?: 'auto' | 'human' }              # 本地动作 / 闸门合一
wait: { to: string, expect?: string, retry?: { attempts, max, nextAt? } }
```

- `request_id` 不落列：`<workId>:<id>@r<rev>` 派生；旧 rev 的回执不匹配当前 → 记 stale 事件、不改 status。
- `work_events` 新增可空列 `step_id`；kind 6 个：`step.created / updated / notified / receipt / done / cancelled`
  （`notified` 的 `data.reason` = sent | nudge | escalate）。

## 2. 关键规则（已实现）

- **strict type+data**：`parseWorkStepData` 校未知键 / 必填 / 类型 / 数值；`id` 校验可读 slug；`after` 拒自依赖与重复。
- **rev++ 语义变更**：`updateWorkStep` 改任意字段 → `rev+1`；若原 `waiting` 退回 `open`，`retry.attempts` 归零、`nextAt` 清除。
- **回执校验**：`recordWorkStepReceipt` 仅当 `status='waiting'` 且 `requestId === requestIdOf(step)` 才标 `done` + 记 `step.done`；
  否则只记 `step.receipt`（`accepted:false`）。
- **扫描（纯函数）**：`stepScanAction(step, now)` 只看 `wait` + `waiting` + `retry.nextAt <= now`：
  `attempts < max` → `nudge`；`attempts >= max` → `escalate`；escalate 清 `nextAt` 后不再返回动作（避免刷屏）。
- **after 依赖**：`canStartStep(step, byId)` = `open` 且全部前置存在且 `done/cancelled`；未知前置不放行。
- **归档阻挡**：`isStepBlockingWork` = `open | waiting`（未 done/cancelled 的 step 不让 Work 收口）。
- **删除 Work**：`deleteChat` 一并删 `work_steps`。

## 3. 已完成 / 未做（试验边界）

已完成（可跑）：
- 迁移 163 `work-steps`（建表 + `work_events.step_id`）；生产库副本演练通过（`verify-migration-prod.mts`：✅ 升级路径走得住）；
- `@diy-agent/work`：`steps.ts`（纯规则）+ `stepStore.ts`（持久化）+ 出口导出；
- `entity-runtime` `Store`：`addWorkStep / updateWorkStep / notifyWorkStep / recordWorkStepReceipt / completeWorkStep /
  cancelWorkStep / listWorkSteps / workStepOf / scanWorkSteps / listStepEvents`；
- 测试 `pkgs.ts/agent/entity-runtime/tests/work-steps.test.ts`：16 条全过（含工具面）；`worker.test.ts` / 迁移测试回归过；
- **RPC `works.steps.*`**（protocol `worksApi.steps` + server 手写路由：list/add/update/notify/receipt/complete/cancel）；
- **agent 工具 `work_step_*`**（7 个，同语义；`WorkStepHost` 端口 + `buildWorkTools({ steps })` + bot-runtime 注入 task/worker/project 房）；
- **扫描器 + 真通知**：`stepSupervisor.ts`（纯编排：scanWorkSteps → notifyWorkStep → notifier.nudge/escalate；失败进 errors 不阻断）+ app.ts `mountWorkStepsLoop`（60s 定时；nudge → 向目标 bot 房/Work 房发系统消息；escalate → `requestAsk` 建 ask 卡，选项重试/跳过/接管/取消）；
- `./sha.sh check fast` EXIT 0；测试 18 条全过。

后续三项（Work #287，已补）：
- **escalate ask 回答自动回写**：escalate 的 ask note 带 `[work-step:<workId>:<stepId>@r<rev>]` 标记；`asks.answer`
  成功后 `applyWorkStepAskAnswer` 直接驱动 step —— retry（`resetAttempts`：attempts 清零 + nextAt 重排）、
  skip（→ done）、cancel（→ cancelled）、takeover（不改状态 + journal 留痕）；旧 rev / 已终态不回写；
- **归档 blocker**：`acceptWorkCore` / flow-loop `closeWork` 拒掉还有 open/waiting step 的 Work
  （`work/steps-open`，auto 挡同判据、安静跳过）；
- **UI**：左栏 Work 卡片展开区 `WorkStepsSection`（`works.steps.list`，只读；显示 status / type / rev / 等谁 / 通知次数；
  未完成条数提示「挡归档」）。

## 4. @bot 评审与修正（2026-12-30）

@bot 看完 `50e171402`：方向认可，值得继续；字段已收敛 OK。三处小改已补：
- `updateWorkStep` 传入相同值不误伤（无变化直接返回，不 rev++ / 不 reset waiting）；
- `recordWorkStepReceipt` 回执事件用派生 eventId（同 requestId 重投幂等，不重复记 receipt/done）；
- `after` 加轻量环检测（A→B→A 拒绝；未知前置仍允许建但不放行）。

下一步顺序（@bot 定）：**works.steps.* RPC + agent 工具** → 扫描器 + notify/escalate 真发消息 → UI。
分支叠在未合入的 `281-work-model`（#1393）上；等 #1393 合入后 rebase 到 main 再开 PR。

## 5. 待评审问题

1. `work_steps` 独立表 + `type+data` 是否 OK；字段是否还能再砍？
2. `do` 的 `verify` / `acceptBy` 目前只是文本/枚举，是否需要机判器字段（expr/脚本）？
3. `work_events.step_id` 新列放 163 迁移是否合理（vs 并进 162）？
4. 扫描器定时 60s（目前 app.ts 写死；是否要配置/事件驱动再议）。

## 6. 缺口补齐（Work #290，2026-12-30）

针对 lab 评估（`/project/diy` 的房间对话）指出的缺口：

- **steps 进 Work 上下文**：`WorkContextFacts.steps` → `vars.works.<key>.steps` 摘要行（只列 open/waiting）：
  `id (type/status [r<rev>] [after=…] [dueAt=…]): title [→ to] [· requestId=…]`；每 Work 最多 12 行（超出给计数提示）；
  waiting 带 requestId（回执直接抄）。节点值由 bot-runtime `refreshWorksContextData` 拉 `listWorkSteps`。
- **open 也扫**：`stepScanAction`：`status=open && dueAt 过期 → escalate`（do / wait 一样）；`scanWorkSteps` 的 SQL 纳入
  open+dueAt 过期行（同一次定义只 escalate 一次：按 `step.notified(escalate)` 事件 vs `updated_at` 抑制）；`do` 的 notify
  只记事件不改状态（换新 dueAt / 新 rev 后重新生效）。escalate ask 文案区分「过期未开始」与「等回执超时」；
  ask 回答 `retry`：wait → 重排 nudge；open do → dueAt 重排到 5 分钟后。启动首轮扫描（已有）即覆盖重启对账。
- **after 强制**：`completeWorkStep` 前置未满足拒（`force=true` 仅给 escalate ask 的「跳过」）；`addWorkStep` /
  `updateWorkStep` 拒 after 指向不存在 step（不再「未知前置先允许建」）。
- **回执门槛**：`works.steps.receipt` / `work_step_receipt` 的 `requestId` 可省（缺省 = 当前 rev 派生）；
  `WorkStepHost.requestIdOf` 由宿主注入（work-tools 不直引 `@diy-agent/work` 值实现，避免 barrel 闭包）。

仍留待后续：消息文字→回执的自动关联（任意消息不对应回执，需单独设计）；`failed` 状态；`acceptBy` 的执行点。
