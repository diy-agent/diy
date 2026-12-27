> 状态：候选 · 2026-12-27 · 批 11 / u42（worker 租约）设计
>
> 上游：`docs/plans/2026-12-27-bot-first-architecture.md` §5「Worker = 租约」· §11.1 阶段 4。
> 做法：需求管理（#225）出设计 → 委派子任务实现 → 需求管理 review。

# Worker 租约设计（worker bot · lease · fencing token）

## 0. 一句话

**把「谁在替谁做哪条 WorkItem」做成显式租约：worker bot（origin=worker · parentBotId）+ `work_worker_leases`（work_id · workitem_id · 心跳 · fencing token）+ worker Session 1:1 WorkItem；`work_delegations` 迁到它。**

## 1. 范围

u42 落地四件事（需求原文）：

1. **worker bot**：`agent_bots.origin='worker'` + `parent_bot_id`（= 建它的 owner bot）。
2. **租约**：新表 `work_worker_leases` —— `work_id` · `workitem_id` · 心跳 · fencing token。
3. **Session 1:1 WorkItem**：worker 的会话直接绑它领到的那条 WorkItem（不建 task 账本）。
4. **work_delegations 迁到它**：委派 = 派 worker 租约（不再是「完整子 task」）。

不在本步：task bot / task room 收敛（u43）、权限矩阵全量落地（能做本步写校验即可）、FlowRun。

## 2. 数据模型

### 2.1 新表 `work_worker_leases`（migration `148-worker-leases`）

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | TEXT PK | 租约 id，前缀 `wl-`（同 `dlg-` 风格） |
| `work_id` | TEXT NOT NULL | `work_tasks.id`（Work） |
| `workitem_id` | TEXT NOT NULL | `work_items.id`（被指派的 WorkItem） |
| `parent_bot_id` | TEXT NOT NULL | 派活者（= Work 的 owner bot；建 worker 的 bot） |
| `worker_bot_id` | TEXT NOT NULL | worker bot（`agent_bots.id`，`origin='worker'`） |
| `session_id` | TEXT NOT NULL | worker 的 Session（1:1 该 WorkItem；见 §3.3） |
| `fencing_token` | INTEGER NOT NULL | 每 WorkItem 单调递增（重派就 +1） |
| `status` | TEXT NOT NULL | `active` / `released` / `expired` / `revoked` |
| `heartbeat_at` | INTEGER NOT NULL | 最近心跳（ms） |
| `expires_at` | INTEGER NOT NULL | 过期时刻 = `heartbeat_at` + TTL |
| `created_at` / `updated_at` / `ended_at` | INTEGER | |

索引 / 约束：

- **唯一 active**：`CREATE UNIQUE INDEX work_worker_leases_active ON work_worker_leases(workitem_id) WHERE status = 'active'`（同一 WorkItem 同时只有一张 active 租约）。
  - **实现备注（2026-12-27，PR-A）**：索引键实际为 `(work_id, workitem_id)` —— `work_items.id`（`u1`/`u2`…）只在同一 task 内唯一，不同 task 都有 `u1`；只按 `workitem_id` 建唯一索引会让无关任务互相挡住。
- `work_worker_leases_work` on `(work_id, status)`；`..._worker` on `(worker_bot_id)`；`..._parent` on `(parent_bot_id, status)`。

fencing token 取自 `work_counters`：scope `lease:<workitem_id>`，每次新租约 `next++`（从 1 开始，单调，不回收）。
（实现同索引理由：scope 为 `lease:<work_id>:<workitem_id>` —— 不同 task 的 `u1` 不是一个游标。）

### 2.2 `work_items` 配套列（加法，默认空）

- `assignee_bot_id TEXT`（NULL = 未指派）—— 当前被指派 worker（= active 租约的 `worker_bot_id`，写租约时同步）
- `deliverable TEXT NOT NULL DEFAULT ''` —— worker 的交付正文
- `receipt TEXT NOT NULL DEFAULT ''` —— worker 的回执（做了什么 + 证据）

### 2.3 worker bot（复用 `agent_bots`）

- 建：`origin='worker'`、`parent_bot_id=<owner bot id>`；`entity_kind` / `entity_ref` 为空。
- 用 `origin` 轴区分，不新增 `type` 枚举值（`type` 按现有 `ensureBot` 能落的最简路径，见实现时定）。
- worker **不建 task 账本**（没有 batches / work_items），不是 task。

## 3. 生命周期

### 3.1 acquire（owner bot 派活）

```
acquire({ workId, workitemId })
1. 校验 workitem 属于 workId；workitem 不是 done
2. 该 workitem 已有 active 租约 → 拒（先 revoke 或等过期）
3. fencing_token = ++work_counters['lease:' + workitemId]
4. 建 worker bot（origin=worker, parent_bot_id=调用者）
5. 建 worker Session（1:1 这个 workitem）
6. 插 lease（status=active, heartbeat_at=now, expires_at=now+TTL）
7. work_items.assignee_bot_id = worker_bot_id
→ { leaseId, workerBotId, sessionId, fencingToken, expiresAt }
```

- **先单级**：worker 不能再 acquire（调用者不能是 origin=worker 的 bot）。
- acquire 全程一个事务（唯一 active 索引兜底并发）。

### 3.2 heartbeat / 过期

- 只有当前 active 租约的持有者（`worker_bot_id` + `fencing_token` 都匹配）能 heartbeat：`heartbeat_at=now`、`expires_at=now+TTL`。
- **过期读时懒判**：任何读/写路径遇到 `status='active' && expires_at < now` → 置 `expired` + 清 `work_items.assignee_bot_id`。不要求常驻定时器。
- 过期后可重新 acquire（新 worker → 新 token）→ 重派。

### 3.3 Session 1:1 WorkItem

- 一张 active 租约 = 一个 worker bot = 一个 Session（`session_id` 记在租约上）。
- worker 的会话只服务这条 WorkItem；不建 task / 不建账本。
- 旧租约的 Session 保留只读（不删）；重新 acquire 建新 Session。

### 3.4 fencing token（防旧 worker 覆盖）

- 所有「worker 写 WorkItem」的入口（deliverable / receipt / 事件）必须带 `(worker_bot_id, fencing_token)`；校验 = 该 workitem 当前 active 租约的 token 一致。
- 不匹配 → 拒绝（错误说清：租约已过期 / 已被回收 / token 过期）。
- 只用于 worker 写；人 / owner 的写不走这个校验。

### 3.5 release / revoke

- `release({ leaseId, token })`：worker 干完（或 owner 代收）→ `released`，`ended_at=now`，清 `assignee_bot_id`。
- `revoke({ leaseId, reason? })`：owner 或人回收 → `revoked`；同 workitem 可再 acquire（新 token）。
- 过期 → `expired`（懒判自动）。

## 4. 权限（本步落到的范围）

| 动作 | 人 | owner bot | worker（带有效 token） | 其他 |
|---|---|---|---|---|
| acquire / revoke lease | ✓ | ✓ | ✗ | ✗ |
| heartbeat / release 自己的租约 | ✓ | ✓ | ✓（仅自己 + 有效 token） | ✗ |
| 写 deliverable / receipt | ✓ | ✓ | ✓（仅 assignee 是自己 + 有效 token） | ✗ |
| 置 workitem done | ✓ | ✓（凭 receipt） | ✗ | ✗ |

## 5. API / 工具

RPC 域 `workerLeases.*`（camelCase 同 `workItems.*`）：

- `workerLeases.acquire({ workId, workitemId })` → lease
- `workerLeases.heartbeat({ leaseId, token })` → `{ expiresAt }`
- `workerLeases.release({ leaseId, token })` → lease
- `workerLeases.revoke({ leaseId, reason? })` → lease
- `workerLeases.list({ workId?, workitemId?, status? })` → leases
- `workerLeases.reclaimExpired({ workId? })`（可选：显式跑一遍懒判）

agent 工具：`worker_lease_acquire` / `worker_lease_heartbeat` / `worker_lease_release` / `worker_lease_revoke` / `worker_lease_list`（命名可按 work-tools 习惯微调，但 acquire / heartbeat / release(revoke) / list 四件必须齐）。

## 6. work_delegations 迁到它

现状：`work_delegations`（14 settled + 1 active）是「父 task ↔ 子 task」的委派记录，子任务是完整 task（房 + bot + 账本）。

目标（`bot-first-architecture` §8 不引入独立 Delegation）：**委派 = 派 worker 租约**。

过渡做法（可分两个 PR，先 A 后 B）：

- **PR-A**：新增租约（§2–§5 表 / worker bot / Session / RPC + 工具 / 写校验 / 测试），delegation 不动。
- **PR-B**：委派切流 —— 新委派走 worker 租约（建 worker bot + Session，不建子 task 账本）；`work_delegations` 只读保留（历史 15 条不迁数据、不删表）；旧 child task 机制过渡保留（不新派）。现有 `delegation.pending` / `delegation.report` 等调用面不改（内部挂 lease）。

### 6.1 PR-B 拍板口径（2026-12-27，用户/需求管理确认）

1. **记录模型（方案 A：混合）**：`work_delegations` 仍是委派账本（**新委派照写一行**，migration `149-delegation-lease` 加 `lease_id` 列挂 worker 租约；历史 15 行 `lease_id = NULL` 只读保留 —— 不迁数据、不删表、照常可读可操作）。
   `delegation` 服务 / `pending` / `inbox` / `report` / `approve` / `reject` / `authorizeMerge` / `reclaim` 逻辑与单测零改动 —— 只把「建子 task」换成 acquire worker 租约（worker bot + Session，不建 task 账本 / 不建子批 / 不建 delegates 边）。
   `delegation` = 派工单（幂等 / 回执 / 审批），`lease` = 执行租约（心跳 / fencing），两者不硬并。
   · 新委派 `child_task_id` = worker 的 `sessionId`（worker 用 `delegation.report` childTaskId = 自己 sessionId / `post_message` 回执，靠 `child_task_id` 命中，现有逻辑不动）；`lease_id` 另记。
   · 停止 / 失败补偿（`stopChild` / 收口）对新委派映射成 revoke 租约（按 `lease_id`）；子完则（merged / settled）release 租约 —— 不是删 task。
2. **`parentWorkItemId` 必填**：lease 必须挂 `workitem_id`；`delegation.delegate` / `tasks.spawn` 缺 `parentWorkItemId` → 报错（提示先 `workitem_upsert` 建 WorkItem）。`tasks.spawn` 给了也走 worker 租约（不新派 child task）；老 15 条历史委派照常可读可操作。
3. **worker Session 可运行**：`chatOf` 解析 `type='worker'`（从租约 + 父 Work + WorkItem 投影，data 带 title / dir / projectId / workId / workitemId / leaseId；**不进侧栏**、不落 task 行）；delegate 的首条 prompt 投到该 Session 叫醒 worker；worker 的上下文（`vars.task.parent` 等）与回执落在既有 `post_message` 自动回执机制上（sender 的 taskId / domainId = sessionId）。
4. **`delegate` 返回的 `task` 字段**：worker Session 的投影（`id` = sessionId、`type: 'worker'`、无 task 行），在 RPC 描述里写清。

### 6.2 PR-B 验收要点

1. `delegation.delegate` / `tasks.spawn`（带 `parentWorkItemId`）→ 建 worker bot（origin=worker · parent_bot_id）+ Session + active 租约；**不建** task 行 / 子批 / delegates 边；委派行 `child_task_id` = sessionId、`lease_id` = 租约 id、status active。
2. 缺 `parentWorkItemId` → 报错（提示先 `workitem_upsert`），不新派 child task。
3. 回执闭环不变：worker（sessionId）→ `delegation.report` / `post_message` → 父 inbox / `pending` → `approve` / `reject` / `authorizeMerge` / `reclaim` —— 与旧 child task 委派同形。
4. worker Session 可运行：`chatOf(sessionId)` 能拿到 actor（type='worker'，不进 `chat.list` / 侧栏）；delegate（autoStart）首条 prompt 投进该 Session。
5. 收口映射：reclaim / failed / stopped → revoke 租约（assignee 清）；merged / settled → release；旧 child task 委派（`lease_id` NULL）行为不变。
6. 历史 15 条 `work_delegations` 行原样可读（`lease_id` NULL）；迁移 149 幂等；`./sha.sh check all` + 相关测试全绿。

## 7. 迁移 / 兼容

- migration `148-worker-leases`：建表 + 索引 + `work_items` 加 3 列（幂等，只补 NULL/新列）。
- migration `149-delegation-lease`（PR-B）：`work_delegations` 加 `lease_id` 列（幂等）；历史 15 行 `lease_id = NULL` 只读保留，不迁数据、不删表。
- 已有 task bot / task room 不动（u43 再收）。

## 8. 验收要点

1. acquire：建 worker bot（origin=worker · parent_bot_id 对）+ lease 行 + assignee 同步 + token=1；同 workitem 第二次 acquire 被拒。
2. heartbeat：有效 token 续期；错 token 被拒。
3. 过期：`expires_at` 过了读 → `expired`；重新 acquire → token=2，旧 token 失效。
4. fencing：旧 token 写 deliverable 被拒；新 token 可写。
5. release / revoke：状态与 assignee 清理正确。
6. Session 1:1：一张 active lease 一个 `session_id`；worker 不建账本。
7. 迁移：空库跑通 148；147→148 升级路径（prod 副本演练）。
8. `./sha.sh check all` + 相关测试全绿。
