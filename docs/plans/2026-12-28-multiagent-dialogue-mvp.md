# 多 agent + 人的对话 MVP 设计（2026-12-28）

> 状态：候选 · 2026-12-28 · 批 12 / u46 设计（多 agent + 人的对话 MVP）
>
> 任务：`#225` 批 12 / u46（设计文档；实现待排）。
> 依据：diy-research `docs/2026-12-27-multiagent-human-dialogue.md`（三空间 · visibility×attention · thread 生命周期 · 人的三个动作 · MVP 三件事）。
> 前置：批 11 Bot 第一模型重构已落地（task→Work · requirement→WorkItem · worker 租约 · task bot 收敛到 dir bot · Work 页 `/work/<id>`）。

## 0. 一句话

在现有 Work / Session / Turn 模型上补五件事：**消息带 work/thread/visibility/attention** · **一张轻表 `work_threads`** · **Work 页的「待我处理」+「上浮流」+ thread 抽屉** · **人的三个动作（回复批注 / 追加约束 / 暂停接管）** · **自动收敛 + 外部快照**。

原文永远只有一个真源（各 bot 的 Session / Turn）；Work 时间线是投影。

## 1. 现有事实（2026-12-28，批 11 之后）

- **Work 没有聊天房**：Work 是白板（`/work/<id>` 页）；工作对话 = 所属项目的 dir bot 房，用 `chat_focus_work` 聚焦某个 Work。
- **消息真源**：`chat_entries`（房间投影） + `agent_session_messages`（bot Session）；worker Session 1:1 WorkItem（`work_worker_leases`）。
- **已有**：`work_items` / `work_batches` / `work_delegations` / `work_worker_leases` / `work_journal` / `work_artifacts` / `chat_asks`。
- **缺**：Work 级 timeline 投影（消息没带 `work_id`）；agent 间对话没有独立 thread（只有委派=父子）；没有 `visibility` / `attention` / `kind`。

## 2. 数据模型最小增量

### 2.1 Turn / 消息级字段

在 Turn 的投影（`chat_entries` 一行 / `agent_session_messages` 一行）上带：

| 字段 | 取值 | 说明 |
|---|---|---|
| `work_id` | TEXT（可空） | 归属 Work；空 = 不属于任何 Work |
| `thread_id` | TEXT（可空） | 属于哪个 thread（`work_threads.id`）；空 = 不属于 thread |
| `visibility` | `bot-only` / `agent-only` / `mixed` / `human-only` | 谁能看（人是否能在默认视图里碰到） |
| `attention` | `silent` / `digest` / `notify` | 要不要上浮（折叠 / 进最近进展 / 进「待我处理」） |
| `kind` | `chat` / `conclusion` / `decision` / `ask` / `receipt` / `summary` | 事件类型（升级判据看它，不看文本） |

- **两轴独立、可升级**：`visibility` 与 `attention` 可在事件发生时升级（不是创建时写死）。
- **默认值**按场景（见 §2.3）；旧数据按 sender 推断（不迁移历史）。

### 2.2 一张轻表 `work_threads`

```sql
CREATE TABLE work_threads (
  id                 TEXT PRIMARY KEY,
  work_id            TEXT NOT NULL,
  topic              TEXT NOT NULL DEFAULT '',
  initiator_bot_id   TEXT NOT NULL,
  participants       TEXT NOT NULL DEFAULT '[]',   -- JSON: [botId, ...]
  state              TEXT NOT NULL CHECK (state IN
                       ('active','waiting_human','paused','resolved','reopened','closed')),
  turn_budget        INTEGER NOT NULL DEFAULT 6,
  used               INTEGER NOT NULL DEFAULT 0,
  conclusion         TEXT,                          -- 一句话结论（升级门票）
  conclusion_refs    TEXT NOT NULL DEFAULT '[]',   -- JSON: 证据 turn/message 引用
  conclusion_by      TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX work_threads_work ON work_threads(work_id, state, updated_at);
```

- **只有这一张表**：不做 event sourcing、不做全量事件总线；原文仍在 Session / chat_entries。
- **状态机**（研究 §3.3）：`active ↔ waiting_human`、`active/waiting_human → paused → active`、`active → resolved → reopened → active`、任意 → `closed`；服务端校验合法迁移。
- **防死循环**（工程手段）：同 `participants` + 同 `topic` 的 open thread 合并；无新信息的 turn 拒绝；`used >= turn_budget` 强制 `waiting_human`。

### 2.3 默认 visibility / attention

| 场景 | 默认 visibility | 默认 attention |
|---|---|---|
| 人 ↔ bot 在房间 | human-only（实为「我和 A」） | notify 给 A |
| bot A → bot B 讨论（1:1 / 小组） | agent-only | silent |
| thread 出 conclusion | agent-only | digest |
| thread 卡住 / 冲突 / 超预算 | 升 mixed | 升 notify（决策卡） |
| bot 明确在问人（ask） | mixed | notify |
| 外部 bot（豆包 / ChatGPT）往返 | agent-only + external 标 | silent（折叠卡） |
| 验收 / 取消 / 改目标 | mixed | notify |

## 3. 投影与接口

### 3.1 Work 时间线是投影（不是新存储）

- **上浮流**（默认）＝ `work_id = ? AND attention IN ('digest','notify')`，按时间倒序。
- **全量流**（可切）＝ `work_id = ?`。
- **thread 抽屉** ＝ `thread_id = ?`，就地展开原文（不换页）。
- **待我处理队列**（§3.3）独立于两条流。

### 3.2 RPC 草案

- `work.timeline({ workId, mode?: 'surface' | 'all', cursor?, limit? })` → `Item[]`（投影，带 `visibility/attention/kind/threadId`）
- `threads.list({ workId? })` / `threads.get({ id })` → Thread + 原文
- `threads.start({ workId, topic, participants, turnBudget? })`
- `threads.conclude({ id, conclusion, refs? })` → `state=resolved`
- `threads.pause({ id, on })` / `threads.reopen({ id })` / `threads.close({ id })`
- `attention.list({ workId? })` → 待我处理队列（已合并去重）
- 动作：`human.reply({ messageId, text })` · `work.addConstraint({ workId, text })` · `work.pause({ workId, on })`
- 新字段随现有 RPC 投影带出（不新开取数通道）；逐域拆文件遵守 RPC 契约规范。

### 3.3 「待我处理」队列的输入与去重

输入（全部是事件类型，不是正则）：

1. `ask` pending（`chat_asks`）
2. `decision`（thread 升级产生的决策卡）
3. 待验收（批 awaiting_accept）
4. 被 @（人 from=human 的 mention）
5. 卡住（worker lease 过期 / 委派 blocked）

去重/过期：同 `(work_id, workitem_id, kind)` **合并**为一条（带 count / latestAt）；已处理（answered / expired / 已收批）自动**出队**。

## 4. 人的三个介入动作（MVP 只做三个）

| 动作 | 落在哪 | 数据效果 |
|---|---|---|
| **回复 / 批注** | 该 thread 那条 turn 的 reply | 新建一条 `from=human` 的 turn（`reply_to` 指回那条）→ 作为 **HumanTurn 追加到目标 bot 当前 Session 末尾**（保留历史前缀、不重建上下文 / 不毁 prefix cache）；只投给该 thread 的相关 bot（不写回主房间）；`waiting_human` 直接唤醒，运行中入队 |
| **追加约束** | `work_constraints`（新表：`id, work_id, text, by, at, state`） | 结构化条目；相关 bot 下一轮上下文自动带上；已 `resolved` 的 thread 可 `reopened` |
| **暂停 / 接管** | thread / Work / bot | thread `state=paused`（owner 改 human）；`worker_lease.revoke` + 当前 turn 停止；Session 上下文保留；bot 只可提交建议 |

其余动作（@ 拉人入局、要求总结）后置，不进 MVP。

## 5. 自动收敛与升级

- **升级触发器**（事件类型）：`conclusion` 完成 / 超 `turnBudget` / 冲突（显式 `decision`）/ 被 @ / 验收节点。
- **超预算**：`turn_budget` 耗尽 → `state=waiting_human` + 决策卡（`kind=decision`，visibility 升 `mixed`，attention 升 `notify`）。
- **自动收敛兜底**：预算尽 / 无新信息（重复问题 / 重复 turn）/ 超时无新 turn → 自动写 `summary` 回写 Work（`kind=summary`，`attention=digest`）；摘要不替代原文。
- **决策卡**：`{ question, options[], default? }`；**不自动替人选**（超时保持 `waiting_human`，只降 attention 频率）。
- **摘要可追源**：summary / conclusion 必须带证据 turn ref。

## 6. 外部快照（豆包 / ChatGPT）

- **不是成员**：不建 Session / 记忆，不能「回帖」；只能「向它发新请求」。
- **建模**：`externalActorId = external:<app>/<conv>` + `proxyBotId` + `polledAt` + `stale`。
- **UI**：一张**外部快照卡**（我们发出的上下文快照 / 回复原文 / 抓取时间 / stale / 调用者的采纳结论）。
- 它在 thread 里是一个 **leg**，写在同一条 timeline 上。

## 7. 实现顺序（三步，各自可验收）

| 步 | 做什么 | 验收 |
|---|---|---|
| **M1 数据 + 投影（看得见）** | 迁移加 Turn 字段（work_id / thread_id / visibility / attention / kind）+ `work_threads` 表；Work timeline 投影（上浮流 / 全量流）；「待我处理」输入与去重；Work 页展示（上浮流 + 待我处理 + thread 抽屉） | 迁移幂等；旧数据推断 visibility；lab 里 Work 页能看到投影；`check all` 0 error |
| **M2 动作 + 队列（插得上）** | 三个介入动作（HumanTurn 追加尾保 prefix cache / 追加约束 / 暂停 → lease revoke）；升级规则（超预算 → 决策卡） | ab 反例：回复进 Session 尾且 cacheHit 不跌；pause 后 lease revoked；决策卡进「待我处理」 |
| **M3 自动收敛 + 外部快照（收得住）** | 自动 summary（预算尽 / 无新信息 / 超时）；外部快照卡（external 链 + stale） | 超预算 → 决策卡；超时 → summary 回写且带 ref；快照卡标 stale |

每步 1 PR（带 changeset 如改 publish-target）；**不做**事件总线 / 跨 Work thread / 复杂辩论。

## 8. 红线（不做）

- 不把 agent 间对话原样堆进 bot 房间 / 人的主时间线；也不全塞进发起 bot 的 Session（毁 prefix cache）。
- 不建「多 agent 聊天室 / 群聊」作为核心实体。
- 不做 event sourcing；Work 时间线只是投影。
- 不给外部 bot 建 Session / 记忆，不伪装成在线成员。
- 摘要不能替代原文，不能丢来源。
- 不靠缩进 / 颜色区分人与 agent（用 from chip + 默认过滤）。
- 不让 agent 无限互聊（必须 turnBudget + 强制升级）。
- 不迁移历史数据（老数据按 sender 推断 visibility）。

## 9. 开放问题（实现前拍板）

1. thread 里人的回复投给谁：被引用 turn 的 author，还是全部 participants？（建议：投给 author + 发起者；其余带摘要）
2. 待我处理去重/过期规则（建议：同 WorkItem 同 kind 合并；处理或 7 天过期出队）。
3. 决策卡超时默认（建议：不自动决定，保持 `waiting_human`）。
4. 外部快照的「采纳」判定（建议：由调用 bot 在 conclusion 里引用 external turn）。
5. 约束的存放位置（建议：`work_constraints` 表 + Work 页约束区）。
6. Worker 的 Session 是否也进 thread（建议：暂不进，只在 Work 投影里带 work_id）。

## 10. 参考

- diy-research `docs/2026-12-27-multiagent-human-dialogue.md`（研究结论 / 三空间 / MVP 三件事）
- `docs/plans/2026-12-27-bot-first-architecture.md`（Work / Session / Turn 模型）
- `docs/plans/2026-12-27-task-bot-convergence.md`（task bot 收敛 / Work 页）
- `docs/plans/2026-12-27-worker-lease.md`（worker 租约 / revoke）
