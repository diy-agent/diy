# Work 重构遗留数据盘点与迁移方案（2026-12-28）

> 状态：定稿 · 2026-12-28 · 批 14 / u51 设计 + u52 实现（迁移 153 `legacy-work-migrate`）+ u54 兼容路径退役已落地（见 §6）
> 范围：批 11 重构（task→Work · requirement→WorkItem · task bot→dir bot · worker 租约）后，系统里仍为旧形态的数据。
> 口径（用户 2026-12-28 拍板）：
> 1. 旧子 Work 迁移范围 = **全部 40 个**（6 个父 Work，diy 28 + cops 2 + quant 10）
> 2. 子 Work 自带的批 / WorkItem = **跟批一起搬**（child 批 → 父 Work 新批，条目迁进去）
> 3. 旧 task session → worker session = **全部 226 个**（含非子 Work 的旧 task bot）
> 4. 旧子 Work 的壳与遗留 = **迁完删干净**（保留数据：迁到新结构 / 历史 session 可查）
> 目标：减少数据兼容，旧路径可删；数据不丢（原文/历史 session 仍可查）。
>
> **实施口径（u52 落地，按 151 批退役后的现状调整）**：
> - 迁移号 = **153**（`legacy-work-migrate`；152 已被 u78 的租约改 Work 级占用）；`work_batches` 已在 151 删掉，旧批不搬 —— 旧批里的 WorkItem 直接迁到父 Work（在 `work_items` 里重编号），不建批。
> - 旧子 Work → 父 Work 一条代表 WorkItem（`原 #CN 标题`）；子 Work 的 WorkItem 迁父重编号（标题带 `[原 #CN]`）。
> - 迁完子 Work 后仍无任何 WorkItem 的 Work 补一条代表 WorkItem（标题 = `task.title`）。
> - 缺字段补值：空 deliverable/receipt 写「（历史回填）…」；空 assignee_bot_id 回填该 Work 的旧 task bot（转换后的 worker）。
> - 旧 task bot → worker bot（同 id · `type/origin='worker'` · `deleted_at=NULL` · `parent_bot_id=owner_bot_id` · instructions/color 换成 worker 出厂值）；孤儿 bot 删。
> - 历史租约（152 起租约已是 Work 级、无 `workitem_id`）：子会话 `work_id=父 Work`；普通 Work 会话 `work_id=该 Work`；`fencing_token` 按 Work 递增（连同 `lease:<workId>` 计数器）；`status='released'`、`session_id=原 task id`；`chat_entries` / `agent_session_messages` 原地不动。
> - legacy delegation 挂历史租约（`wl-legacy-<taskId>`）+ 补缺失 `parent_workitem_id`；`parent_batch_id` / `child_batch_id` 清空；delegates 边 / 子 task 行 / `pinned_at` 清掉；不可达的孤儿 artifacts 删除。

## 1. 盘点（生产库 2026-12-28 11:4x，只读查询）

### 1.1 旧子 Work（`work_links kind='delegates'`，40 条 = 40 个子 Work）

| 父 Work | 项目 | 子 Work 数 | 说明 |
|---|---|---|---|
| #94 workflow需求 | diy | 7 | 全 closed |
| #211 temp | diy | 2 | 全 closed |
| #220 架构评审 diy 侧待办 | diy | 3 | 221 / 222 / 223（**open**） |
| #225 diy-需求管理 | diy | 16 | 226..243（242、243 等；全 closed） |
| #195 xx | cops | 2 | 224（**open**）、235（closed） |
| #143 nb-需求管理 | quant | 10 | 199..214（全 closed） |
| **合计** | | **40** | 36 closed + 4 open |

### 1.2 子 Work 自带的批 / WorkItem

| 项 | 数 | 备注 |
|---|---|---|
| 子 Work 的批次 `work_batches` | **52** | 47 closed + 5 open；含 #239（8 批）、#235（3 批） |
| 子 Work 的 WorkItem `work_items` | **123** | 分布在 39 个子 Work（#242 为 0）；逐条含 todos / plan / git / notes 原样保留 |
| 子 Work 的 journal | 75 | `work_journal.chat_id` = child id |
| 子 Work 的 artifacts | 963 | `work_artifacts.chat_id` = child id（含工作产物） |

### 1.3 旧 task bot / 旧 task 房（= 旧 task session）

| 项 | 数 | 备注 |
|---|---|---|
| `agent_bots type='task'` | **226**（全部已软删） | 223 个能对上现存 task；**3 个孤儿** bot（domain_id 指向已删 task） |
| 其中带会话消息 `agent_session_messages` 的 | 209 bots / **267,221 条** | bot_id = task bot id |
| 旧 task 房 `chat_entries`（chat_id = task id） | **266,223 条 / 210 个旧 task 房** | 其中 37 个旧 task 房（子 Work，8,294 条）、173 个旧 task 房（普通 Work，257,929 条）；task bot 自己写 206,582 条 |
| 旧 task 房里的 `chat_asks` | 864（全在普通 Work 的旧房） | |
| 旧 task 房 `chat_read` / `chat_deliveries` | 184 / 7,407（子 Work 143） | |
| 有 task 但无旧房的任务 | 15 | 含 220/221/222/223/246/247 等（还没聊过 / 新模型建的） |

### 1.4 旧委派 / 旧字段 / 孤儿

| 项 | 数 | 处理 |
|---|---|---|
| `work_delegations` legacy（`lease_id IS NULL`） | **17**，全 settled；15 条有 parent_workitem_id | 改写到新形态（见 §2.5） |
| `work_tasks.pinned_at` 非空 | 14 | 清空（Work pin 语义退场） |
| `work_tasks.model_key` / `instructions` / `flow_id` / `approval_mode` | 223 / 2 / 12 / 0 | 保留（新列仍有效） |
| `work_items.source_message_id` 非空 | 2,487 / 2,640 | 保留（只是旧消息 id 字符串） |
| `work_items.assignee_bot_id / deliverable / receipt` | 全空（0/0/0） | 迁移时可按需补 assignee |
| 孤儿 `work_batches`（task 不存在） | 7 | 清理 |
| 孤儿 journal / artifacts（chat_id 既非 task 也非 project） | 4 / 173 | 清理或归到对应处 |

### 1.5 代码里的兼容面（要退役的路径；u54 已全部删除，见 §6）

- `work_links kind='delegates'`：`tasks.list` 的 `delegatedBy`、侧栏/`DelegationCard`、委派树深度（policy）、`tasks.remove` 级联、`tasks.closeCompleted` 的 delegate 子任务口径。
- 旧 task 房只读路径：`chat.history` 对旧 task id 的 `readOnly` 口径 / Work 页历史对话按 `chat_id=taskId` 读。
- 旧 task bot 行（`type='task'`，226 行软删）与 `listChats` 不再派生 task 房的兼容注释。
- 旧 delegation（`lease_id IS NULL`）的 `stopChild` / `close` 分支（`app.ts` 的「旧 child task 委派走原路」）。
- Work 页/列表里 `delegatedBy` 父子展示、delegates 边级联等。

## 2. 迁移映射（新结构 Sink）

原则：**不搬大消息表**（`chat_entries` / `agent_session_messages` 原地保留，只改归属/身份），避免重写 26 万行；其余小表重编号迁移。

### 2.1 子 Work C（父 P）

| 旧 | 新 | 补的值 |
|---|---|---|
| child `work_tasks` 行 | 删除（迁完） | — |
| child 的「WorkItem 载体」 | **父 P 的一条新 WorkItem**（新 id/number/seq；text = `原 #CN title`，可附 summary） | status：C.closed → closed；C.open → open |
| child 的每个 batch（52 个） | **父 P 的新 batch**（新 batch id，标题保留，可带 `[原 #CN]` 前缀） | 保留 todos/plan/git/notes/flow/closed_at |
| child batch 里的 WorkItem（123 条） | 迁进父 P 对应新 batch（父 P 内重编号 id/number） | 原 deliverable/receipt/status 原样；标题带 `原 #CN` |
| child journal（75）/ artifacts（963） | `chat_id` 改父 P、`workitem_id` 改对应新 WorkItem（或父 P 的「原 #CN」那条） | — |
| `work_links delegates` 边（40） | **删除** | — |

> 若「child Work 本身 → 一条 WorkItem」与「child 的批→父新批」冲突（WorkItem 必须挂在某个批），则 child 本身那条 WorkItem 放进「迁移自 #CN」的新批里或单独的「旧子任务迁移」批（实现时二选一，统一即可）。

### 2.2 旧 task session → worker session（全部 226 个旧 task bot）

对每个旧 task bot B（`domain_id` = task id T）：

| 旧 | 新 | 补的值 |
|---|---|---|
| `agent_bots` 行 B | `type='worker'`、`origin='worker'`、`deleted_at=NULL`（**同一 bot id**，保留 `agent_session_messages` 关联） | `parent_bot_id` = T 的 `owner_bot_id`（dir bot）；`entity_kind/entity_ref` 按需 |
| 会话载体 | `session_id` = 原 task id（**= 原 `chat_entries.chat_id`，零拷贝**） | — |
| 新增 `work_worker_leases` 行 | 历史租约：`work_id` / `workitem_id` / `worker_bot_id`=B / `session_id`=task id / `parent_bot_id` | status='released'（历史终态）；`fencing_token` 按 workitem 递增；`created_at`=task.createdAt、`ended_at`=task.closedAt；`heartbeat/expires` 用同值 |
| `chat_entries`（266,223 条） | **不动**（chat_id = task id = session_id） | workerChatOf(sessionId) 即可解析出新 worker 会话 |
| `agent_session_messages`（267,221 条） | **不动**（bot_id = B，已转 worker bot） | — |
| `chat_asks` 864 / `chat_read` 184 / `chat_deliveries` 7,407 | 不动（chat_id = session id） | — |
| 旧 task 房只读兼容（`readOnly`） | **删**（同一条 chat 现在就是 worker session） | — |

- **子 Work 的 task session**：lease 绑到 §2.1 里它在父 P 的新 WorkItem（`work_id` = 父 P）。
- **非子 Work 的 task session**（173 个有旧房的 Work）：lease 的 `workitem_id` 怎么挂？
  - 方案 A（推荐，补特殊值）：`workitem_id = ''` 表「Work 级历史会话」（workerChatOf 标题 fallback 用 task.title）；不污染 WorkItem 账本。
  - 方案 B：给每个旧 Work 建一条「历史会话」WorkItem（+新批），完全像新数据但要造 173 条条目。
  - 实现时二选一并写清注释。
- **3 个孤儿 task bot**（domain_id 指向已删 task）：删除（无归属，无数据价值）。

### 2.3 旧 task bot 的 `agent_session_state` 等旁路表

- `agent_session_state` 按 bot_id 存：改 worker 后可继续读（保留）；否则清。
- `chat_focus_work`、`chat_drafts` 等：按 chat_id=sessio id 继续有效。

### 2.4 旧字段 / 孤儿清理

- `work_tasks.pinned_at` 清空（14 条）。
- 孤儿 `work_batches`（7）/ 孤儿 journal（4）/ orphan artifacts（173）清理或修复归属。
- 旧 `agent_bots` 3 个孤儿 task bot 删除。

### 2.5 legacy `work_delegations`（17 条，全部 settled）

改写成新形态：`child_task_id` 改为对应 session_id（= 原 child task id，值一样，语义变成 worker session）、`lease_id` 填新历史租约 id（lease 行 id 与新委派对应）、`parent_workitem_id` 保持。改完所有 delegation 行都是「有新 lease」形态，旧 `lease_id IS NULL` 分支可删。

## 3. 落地步骤（建议拆 3 个 PR）

1. **迁移实现（migration 153 + 自测）**
   - 新增 `pkgs.ts/core/migration/src/153-legacy-work-migrate.ts`（幂等；事务；不改历史 migration checksum）。
   - `work_items` 重编号在迁移内完成（跳过已占号 + 推进 `work_counters`）；`workerChatOf` 标题走 Work 标题（152 已改）。
   - 单测 `pkgs.ts/agent/entity-runtime/tests/legacy-work-migrate.test.ts`：旧库 fixture → 迁移后断言代表条目 / 重编号 / worker bot + 历史租约 / workerChatOf 可解析 / journal+artifacts 归父（撞 UNIQUE 合并）/ delegates 边与子 task 已删 / legacy delegation 改写 / 字段补值 / 幂等重跑无变化。
2. **兼容面退役（迁移合入后；u54 已落地，见 §6）**
   - 删 `work_links delegates` 相关读路径（tasks.list delegatedBy / DelegationCard / 委派树深度 / remove 级联 / closeCompleted 口径）；
   - 删旧 task 房 readOnly 路径 & task bots 相关兜底；
   - 删 legacy delegation（lease_id null）分支；
   - 更新文档/知识库。
3. **生产演练 + 上线**
   - prod db 副本（备份）跑迁移脚本 → 对账 + 抽检 Work 页/历史 session；
   - 用户重启生产 → 迁移在 boot 应用 → 上线核验（父 Work 的 WorkItem/批在；旧 session 可查；`chat.list`/`tasks.list` 正常；无 startup-error）。

## 4. 风险与防呆

- **重编号冲突**：WorkItem id/number 按 (task_id) 唯一 → 父 P 内重新选号（记映射表）；batch id 也按 (task_id) 唯一 → 新开号。
- **幂等**：迁移重跑必须无副作用（用迁移标记表/判「已迁」）；历史 checksum 不改。
- **大表不动**：chat_entries / agent_session_messages 原地不动（26 万条），只改身份归属（bot 行 + lease 行）。
- **旧 id 引用**：`work_journal.chat_id`、`work_artifacts.chat_id`、`work_delegations`、`chat_ask.chat_id` 等按映射改；`source_message_id` 原样保留。
- **回滚**：迁移在事务里；演练先副本；上线前备份 diy.db。
- **删除不可逆**：child task 行 / delegates 边删前先记一份备份表（或迁移 JSON dump 到 artifacts）。

## 5. 验收清单

- [x] migration 153 幂等（fixture 单测覆盖重跑无变化）
- [x] 旧子 Work → 父 Work 代表 WorkItem + 子 WorkItem 重编号迁入（旧批已在 151 退役，不建批）
- [x] 旧 task bot → worker bot + released 历史租约（session_id = 原 task id，chat_entries / session messages 不动）
- [x] delegates 边 / 子 task 行 / legacy delegation / pinned_at 清理 + 缺字段补值
- [x] `./sha.sh check all` 0 error（本 PR 跑）
- [x] 旧兼容路径无引用残留（grep 验证；u54）
- [ ] prod 副本演练通过 + 生产重启后上线核验通过（u53）

## 6. 兼容路径退役（u54 落地）

- **delegates 边 / 归拢读路径**：`LINK_KINDS` 去掉 `delegates`；`tasks.list` / `chat.list` 不再投影 `delegatedBy`；`DelegationCard` 与实体聊天 UI 的委派缩进 / 置顶父子逻辑删除；`tasks.remove` 不再级联子树（worker 租约/会话由 `deleteChat` 按 `work_id` 清）；`tasks.closeCompleted` 及其专属 `pendingCloseOf` / `cascadeStatusToDescendants` 删除；策略树深改由 `work_delegations` 父子链现算。
- **旧 task 房只读**：`chat.history` 删掉 `taskOf(id)` 兜底与 `readOnly: true` 返回（旧 task 会话已由 153 迁为 worker session，走 `workerChatOf`）；`listChats` 注释同步。（`hasChat` 对 Work id 的事件流订阅保留：`ledger.changed` / `done` 仍在该频道上广播。）
- **legacy delegation**：`stopChild` / `onConcluded` 删掉 `lease_id` 为空时「关闭/重开旧 child task」的兜底分支；`onReactivated` 钩子退役；`leaseId` 仅保留创建中 / 建子失败可空的新形态语义。
- **文档**：本节 + §1.5 / §3 / 验收清单更新。
