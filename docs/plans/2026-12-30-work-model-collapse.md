# Work 模型收敛：执行者并回 Work（1:1）+ 取消 delegation + 统一 work_events（Work #281）

> 状态：草稿
> 2026-12-30。用户裁定：**Work 与 worker 本质是一回事，1:1；根本没有 delegation 这种事**，
> 不能把历史错误设计延续下去；哪怕有类似 `work_delegation_events` 的东西，也不是「委派事件」，
> 而是**工作事件**（这个 Work 历经的关键节点变化）。

## 结论

删掉「委派（delegation）」和独立的「租约（lease）」两套建模，把执行者与评审态并回 `work_works` 行；
所有历史/回执/流程节点统一进一张 append-only 的 `work_events`。**直接切干净**，旧 RPC / 工具不保留别名。

## 目标模型

### `work_works`（新增列，迁移 162）

| 列 | 含义 |
|---|---|
| `worker_bot_id` / `worker_session_id` | 当前执行者（worker bot + 它的 Session；1:1） |
| `fencing_token` | 第几次执行（每 Work 单调 +1，不回收；旧 token 写不进去） |
| `worker_status` | active / released / expired / revoked（读时懒判过期） |
| `worker_heartbeat_at` / `worker_expires_at` / `worker_started_at` / `worker_ended_at` | 执行者生命周期 |
| `review_state` | 评审态（not_requested / pending / approved / rejected / merged / abandoned） |
| `review_request_id` | 派活幂等键（同 Work + requestId 再派返回当前执行者） |
| `review_revision` | 评审态变更版本（随事件同步 +1） |

「每 Work 至多一个 active 执行者」天然成立（单行单值），不再需要 partial unique index / JOIN。

### `work_events`（统一事件表）

- `seq`（自增）· `event_id`（幂等键，可空唯一）· `work_id` · `kind` · `actor` · `attempt` ·
  `workitem_id` · `reply_to` · `artifact_version` · `at` · `data`(JSON)
- kind：`worker_assigned` / `worker_released` / `worker_expired` / `worker_revoked`；
  评审：`review-request` / `blocked` / `settled` / `failed` / `stopped` / `merged` /
  `review-approved` / `reject` / `merge-authorized` / `reclaimed`；
  工作流：`flow.advance` / `flow.skip` / `flow.reject` / `flow.assess` / `flow.switch`

### 迁移 162（`work-model-collapse`）

1. `work_works` 加 11 列（见上）；
2. 建 `work_events`；
3. `work_worker_leases` 每行 → `worker_assigned` + 终态事件；最新一张回填 Work 当前执行者列；
   `work_delegations` 最新一行 → 回填 `review_state` / `review_request_id` / `review_revision`；
   `work_delegation_events` → `work_events`（event_id 原样保留）；
   `work_flow_events` → `work_events`（kind 前缀 `flow.`，字段进 data JSON）；
4. 删表：`work_worker_leases` / `work_delegations` / `work_delegation_events` / `work_flow_events`；
   删 `lease:*` 计数器。

生产副本演练（`./sha.sh migrate verify`）：162 通过，升级路径走得住（源库未改）。

## 代码 / 接口收敛

- **删除** `@diy-agent/delegation` 包（服务并进 `apps/diy/server/work-review.ts`；纯规则/待办投影进 `@diy-agent/work` 的 `review.ts`）。
- **删除** RPC 域 `workerLeases.*` / `delegation.*`；新增/收敛到 `works.*`：
  - `works.spawn`（派执行者 + 投首条说明，幂等 requestId）
  - `works.worker.{assign,heartbeat,release,revoke,list,reclaimExpired,write}`
  - `works.events` / `works.report` / `works.review{Approve,Reject,AuthorizeMerge,Reclaim,Inbox,Wait,Pending}`
- **删除** agent 工具 `worker_lease_*`；新增 `work_worker_{assign,heartbeat,release,revoke,write}`。
- Store：`assignWorker` / `heartbeatWorker` / `releaseWorker` / `revokeWorker` / `listWorkers` /
  `reclaimExpiredWorkers` / `writeWorkerOutput` / `workerOfWork` / `workerBySession` /
  `appendWorkEvent` / `listWorkEvents`；旧的 `*WorkerLease*` / `*Delegation*` 方法删除。
- 广播事件 `lease.changed` → `worker.changed`；store 钩子 `onLeaseChange` → `onWorkerChange`。
- UI：`diy.workerLeases.list` → `diy.worksWorker.list`（`works.worker.list`，返回 `{ workers, activity }`）。

## 验证

- `./sha.sh check all` EXIT 0（tsc / lint / 迁移指纹 / 迁移校验 / dist / build warnings）
- `./sha.sh build pkgs` EXIT 0
- `./sha.sh migrate verify`：迁移 162 通过（生产库副本演练）
- 相关测试：`worker.test.ts` / `worker-tools.test.ts` / `worker-runtime.test.ts` / `worker-renewer.test.ts` /
  `flow-loop` / `rpc.test.ts`（works.spawn / works.worker.* / 评审闭环）/ `honeycomb` / `botSideColumnView` / `task-bot-convergence` 通过
