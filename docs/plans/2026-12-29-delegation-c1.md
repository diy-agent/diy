# 委派收为 C1 薄叠加：Lease 1:N + review_state（2026-12-29）

> 状态：定稿（Work #256 u1）· 迁移 154（`delegation-review-state`）

## 0. 结论先行

| 议题         | 结论                                                                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 两表分工     | `work_worker_leases` = **执行事实**（Work 级锁：TTL / fencing token）；`work_delegations` = 挂在租约上的**可选评审/回执叠加**（只在有 review 往返的派活里存在） |
| 关系基数     | 模型允许 **Lease 1:N Delegation**（不给 `lease_id` 加唯一约束）；当前派活路径仍是一张 active 租约一次委派                                                       |
| 幂等键       | `UNIQUE(lease_id, request_id)`；`request_id` 留在 delegation（不挪到 lease）                                                                                    |
| 删重复/空列  | `parent_task_id`（= lease.work_id）、`child_task_id`（= lease.session_id）、`parent_batch_id` / `child_batch_id`（批模型已退役）、`summary`（无读方）           |
| 状态语义     | `status`（执行态投影）→ `review_state`（评审态投影：`not_requested / pending / approved / rejected / merged / abandoned`），**不再与 lease 状态互抄**           |
| 事件         | `work_delegation_events` 原样保留（append-only 审计历史；不做纯事件重放）；每次评审态变化与事件**同事务**写                                                     |
| fencing 边界 | `fencing_token` 只护**执行写入**（拒绝旧 worker 改 Work）；**不阻止**已有交付的迟到评审（租约过期 / 回收后仍可记录评审，回收后新决策仍按既有规则拒）            |

## 1. 数据模型

```text
work_worker_leases（执行事实：id / work_id / parent_bot_id / worker_bot_id / session_id / fencing_token / status / 时间）
        │ 1
        │ N（lease_id NOT NULL；唯一键 (lease_id, request_id)）
work_delegations（评审叠加：id / lease_id / parent_workitem_id / request_id / revision / attempt / review_state / 时间）
        │ 1
        │ N
work_delegation_events（审计历史：seq / event_id / delegation_id / parent_task_id / kind / reply_to / artifact_version / attempt / at / data）
```

- 父 Work（`lease.work_id`）与子 session（`lease.session_id`）不再落 `work_delegations` 列 ——
  查询 / 服务 / RPC / 投影一律按 `lease_id` 关联 `work_worker_leases` 得出（`DelegationRecord.parentTaskId / childTaskId / leaseStatus` 是只读投影）。
- `attempt` = 该 Work 的租约 `fencing_token`（执行尝试号；重派一次 +1）。
- `review_state` 是当前值（投影）；只有事件驱动的状态变更，且与事件同事务：
  | 事件 kind | review_state |
  |---|---|
  | `review-request` | `pending` |
  | `review-approved` | `approved` |
  | `reject` | `rejected` |
  | `merged` | `merged`（终态） |
  | `reclaimed` | 还没结论（`not_requested` / `pending`）→ `abandoned`；已有 `approved` 等保留；之后封口（迟到事件只落审计） |
  | `blocked` / `settled` / `failed` / `stopped` / `merge-authorized` | 不改评审态 |
- `merged` / `abandoned` 终态；`reclaimed` 封口（同一份规则在 `@diy-agent/delegation` 的 `reviewStateTransition` / `projectReviewState` 与迁移 154 里各实现一次，migration 包零领域依赖）。

## 2. 迁移 154（`delegation-review-state`）

1. 重建 `work_delegations`（删重复/空列、加 `review_state` CHECK、唯一 `(lease_id, request_id)`、索引 `(lease_id, created_at)`）；`work_delegation_events` 不动。
2. 历史 `status=active/settled` → `review_state` 数据修正（逐条按「事件 + 交付 + 租约终态」核查，不机械标 abandoned）：
    - 有事件：按 §1 事件序列投影（如 `reject → review-approved` = `approved`；`reject → review-request` = `pending`；`merged` = `merged`）；
    - 0 事件 + 租约终态 + **无交付** → `abandoned`（worker 从没回过任何回执的死记录）；
    - 0 事件 + 租约终态 + **有交付** → `not_requested`（交付存在但评审从没发起；显式映射）；
    - 租约 `active` → 保持 `not_requested`。
      「有交付」= `parent_workitem_id` 指向的 WorkItem 的 `deliverable` 非空且不是迁移 153 的历史回填占位（`（历史回填）…`）。

## 3. 边界

- **fencing vs 评审**：`worker_leases.write` 要求 active 租约 + 正确 token（执行写入）；委派评审操作（`delegation.report / approve / reject / reclaim`）只校验父子关系与是否已回收，**不看租约状态** —— 租约过期后已有交付仍可评审。
- **收口**：`merged` / `reclaimed` / `settled` / `failed` / `stopped` 仍触发 `onConcluded`（组合根据此 release / revoke 租约）；`reclaimed` 后新的父决策按既有规则拒（`delegation/reclaimed`）。
- **flow-loop**：委派快照改吃 `leaseStatus` + `reviewState`（在办 = 租约 active；评审 pending 但租约已终态 expired/released/revoked 不算在办，不挡验收/归档 —— 2026-12-29 #264 修正：原先 pending 也挡会导致死 pending 永久挡住 Work 验收/归档；异常 = 租约 revoked，或 expired 且评审一直没发起）。
- **接口**：`delegation.delegate` 返回 `delegation.reviewState`（不再有 `status` / `parentBatchId` / `childBatchId`）；`delegation.list` 可按 `reviewState` 筛；`vars.task` 的 `children` 摘要字段 `status → reviewState`，去 `parentBatch`。
