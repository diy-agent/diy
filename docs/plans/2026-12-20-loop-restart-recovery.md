# Loop 会话重启恢复 + 恢复提示自动重连（2026-12-20，任务 #127 / 批 13）

> 状态：草稿（u37 设计稿 · 待评审；u38「恢复提示横条不用刷新自动出现」是独立修复，见文末）。

## 现状（代码路径）

| 环节 | 位置 | 事实 |
|---|---|---|
| 对话模式（普通 / Loop） | `pkgs.ts/agent/entity-runtime/src/bot-runtime.ts` `loopMode` / `loopPolicyId` | **只在进程内存**：重启回 `normal` / `open`（`setLoopMode`、`startLoop` 改的都是字段） |
| 进行中的循环 | 同文件 `loops: Map<botId, ActiveLoopTurn>` | **只在进程内存**；快照只藏在每轮 notice 的 `data.loop` 里（`enqueueLoopTurn`），没有权威的「这个房间是否在循环」记录 |
| 恢复清单 | `apps/diy2/server/app.ts` `recovery.list`（`store.interruptedByChat(appBootAt)`） | 只认「上一进程留下的未投递/未收尾投递」：`pending` 早于本轮启动，或 `working` + 未收尾轮。**一次/进程**（`recoveryServed`） |
| 恢复动作 | 同文件 `recovery.run` → `BotRuntime.recover()` | 只重投 `pendingDeliveries`；若投递对应 notice 是 `kind:'loop'`，从 `notice.data.loop` 还原 `loops` 快照与 `loopMode='loop'` 后重投（`bot-runtime.ts` recoverOnce 内） |
| 恢复提示卡 | `apps/diy2/src/workbench/RecoveryNotice.tsx` | 挂载时拉一次 `recovery.list`（结果缓存进模块级 `view.cached`，重挂载不重拉）；挂在 `App.tsx` 壳里 |

### 为什么「loop 会话重启后恢复不了」

1. **模式是内存态**：用户选了 Loop 模式但还没发消息（armed），或选的自定义策略 `policyId`，重启一律丢失 → 房间变回普通对话。
2. **没有权威循环记录**：循环是否正在跑、跑到第几轮，只能从「还挂着的投递 + 某条 notice 快照」间接猜。崩溃时机一旦错过那两个窗口（例如 `loop_report` 已受理但下一轮还没落成 pending delivery、或投递已 delivered 但 turn 尚未走完 `settleLoopOnTurnEnd`），重启后既不在恢复清单里，也无从还原。
3. **恢复清单没有「loop」这个类别**：`interruptedByChat` 只看投递给不给答，不区分房间是不是 loop 会话；提示卡也就不可能告诉用户「这是循环会话（第 N 轮，策略 X）」，更谈不上给「续跑循环 / 转普通 / 丢弃」的选择。
4. **`recovery.run` 只有一种处置**：对普通会话 = 重投积压消息；对 loop 会话没有语义（没有在途投递时点了也没反应）。
5. 现有从 `notice.data.loop` 还原只是兜底：它要求恢复时恰好有一条 `pending`/`working` 的 loop notice 投递且在本次重建内存之前被处理；这不是一份可设计的机制。

> 另有一个独立的 UI 缺陷（u38，不是 loop 特有）：页面在后台重启期间没刷新时，不重新拉 `recovery.list`，所以提示横条只能刷新后才出现。

## 目标 / 非目标

**目标**

- 重启后能**识别**每个房间上次是不是 Loop 会话、跑到哪一轮、用的哪个策略。
- 恢复提示卡把 loop 项与普通项并列展示，标注「循环 · 第 N 轮（策略 X）」，让用户**选择**怎么处理（延续循环 / 转普通对话 / 不恢复）。
- 任何崩溃窗口都不丢循环状态：不自动开跑（与现有恢复语义一致：用户点选才跑），但选「续跑」一定能从正确的一轮接上，且遵守原有硬约束（人插话 / 待答 ask / 房间非 active）。
- 旧数据/旧库无迁移负担：没有新表记录的旧会话仍走现有兜底路径。

**非目标**

- 不做进程重启后**自动**续跑 loop（现有 `resume: off` 缺省语义不变）；`resume: auto` 下也按同样的「默认选续跑」走。
- 不改 loop 的轮次/策略语义（`WhileOrchestrator`、`dev-review` 等不动）。
- 不负责多 bot 房间（2026-12-13 起一房一 bot；表里仍留 bot_id 字段以便以后）。

## 设计：把 loop 状态落成权威账

### 1. 新表 `agent_loops`（SQLite，迁移新增，一房一行）

> 命名：按迁移 116 定的 `<pkggroup>_<name>` 约定 —— loop 是**运行时**状态（在 `BotRuntime` / entity-runtime，与 `agent_bots` / `agent_turns` / `agent_turn_requests` 同组）→ `agent_` 前缀；不是 `chat_`（对话可见层：时间线 / 投递 / 已读 / 草稿 / 提问）。

```
chat_id      TEXT PRIMARY KEY
bot_id       TEXT NOT NULL
mode         TEXT NOT NULL         -- 'normal' | 'loop'（armed / 运行中都算 loop）
policy_id    TEXT                  -- 当前选择的循环策略（armed 时也有）
status       TEXT NOT NULL         -- 'armed' | 'active' | 'interrupted' | 'ended'
round        INTEGER               -- 当前（或最后）一轮的 round
state_json   TEXT                  -- 策略 state 快照（序列化 JSON）
instruction  TEXT                  -- 本轮基础指令（重试要拼重试说明）
retries      INTEGER DEFAULT 0
human_watermark INTEGER
notice_id    TEXT                  -- 当前轮 notice 的 item id（时间线回查 / 重投用）
turn_id      TEXT                  -- 当前轮 turn id（收口旧轮用）
updated_at   INTEGER NOT NULL
```

- 写入时机（都在 `BotRuntime` 对应方法里，**与现有 notice/delivery 写入同一顺序**）：
  - `setLoopMode`：`mode='loop'` → upsert `status='armed'` + `policy_id`；切回 normal → `mode='normal'`, `status='ended'`。
  - `enqueueLoopTurn`（第 1 轮与每轮受理后）：`status='active'`, 写 round/state/instruction/notice_id/turn_id/retries/human_watermark。
  - `acceptLoopReport` 决定 continue 时：随 `enqueueLoopTurn` 覆写下一轮快照；决定 complete/blocked 或 `finishLoop` 时 → `status='ended'`（保留末态一行，方便恢复清单与审计）。
  - 重启恢复/跳过时按下面的处置写 `status`。
- **权威性**：内存 `loopMode`/`loopPolicyId`/`loops` 启动时由这一行还原；`notice.data.loop` 降级为兜底与时间线展示，不再是唯一真源。
- 与 `agent_bots.state`（paused/stopped）分开：那个管「这一摊停没停」，这张表管「对话模式 + 循环进度」；互不覆盖。

### 2. 启动还原（`BotRuntime` 构造 / 懒创建 actor 时）

- 读到 `agent_loops`：`mode='loop'` → `this.loopMode='loop'`、`loopPolicyId`、`status='active'` 时把快照装回 `this.loops`（`accepted=false`、`turnId` 先记旧值，等新轮建立时替换）。
- **不改任何投递状态、不发指令**（恢复清单仍只读）。是否真正续跑由 `recovery.run` 决定。

### 3. 恢复清单（`diy2.recovery.list`）扩展

- 房间入清单的判据 = 现有 `interruptedByChat` 的并集 **加上** `agent_loops.status='active'`（覆盖「没有 pending delivery 但循环 active」的崩溃窗口，例如 loop_report 受理后还没落下一轮投递、或轮已 delivered 但 turn.end 未落盘）。
- 每条聊天加字段（additive，旧客户端忽略即可）：

```ts
interface RecoverableChat {
  id: string; title: string; messages: number; idleMs?: number;
  /** 上次是不是 Loop 会话；没有这个字段 = 普通会话 */
  loop?: { policyId: string; policyName?: string; round: number; state: 'active' | 'armed' };
}
```

- 排序不变（messages 倒序）；loop 项在提示卡上带徽章「Loop · 第 N 轮 · 策略名」。
- **不**在 `list` 里改 DB（仍是只读）。

### 4. 恢复处置（`diy2.recovery.run` 增加可选 `choices`）

```ts
recovery.run({ chats: string[], choices?: Record<string, 'resume-loop' | 'resume-normal' | 'skip'> })
```

- 缺省：loop 项 = `'resume-loop'`，普通项 = 现有行为（重投）。UI 展开后每行可单独改选择。
- `'resume-loop'`（续跑循环）：
  1. `settleOpenTurn` 收口旧轮（现有逻辑，落 interrupted 事实，**不**新增「没跑完」以外的东西）。
  2. 若有 pending/working 的 loop notice 投递 → 照现有 `recover()` 重投（`notify.kind='loop'`，loop 标记给引擎）。
  3. 若没有在途投递但有 `agent_loops.status='active'`（崩在轮结束后 / 受理后窗口）→ 视为「第 N 轮（或下一轮）未开始」，按 `round/state/instruction/retries` **重新 enqueue 该轮**（带「进程重启中断，继续本轮目标」的重试说明，`retries+1`，受 `MAX_LOOP_RETRIES` 限制；超限 → `finishLoop(blocked)`）。
  4. 恢复前先过原硬约束：`lastHumanChatAt > human_watermark` → `finishLoop(handoff)`；待答 ask → `handoff`；房间非 active → `blocked`。
  5. 策略已不存在（自定义模式被删）→ `finishLoop(blocked, '循环策略不存在')`，不猜默认策略。
- `'resume-normal'`（转为普通对话）：取消 pending 的 loop notice 投递；`finishLoop(exited, '重启后转为普通对话')`；`loopMode='normal'`；`agent_loops` 记 `mode='normal', status='ended'`。普通积压投递照常重投。
- `'skip'`（不恢复）：不动投递（保持 interrupted 状态）；`agent_loops.status='interrupted'`；内存不装 loop；时间线落一条**给人看**的 notice「循环未恢复（进程重启后跳过）」；用户以后可手动再过一遍或在底栏重新选 Loop 模式。
- 幂等：`recover()` 现有 `recovering` 守卫；`recovery.run` 同一 room 重复点只生效一次；`agent_loops` 状态机 `active → ended/interrupted` 单向。

### 5. 时间线与 UI 口径

- 恢复续跑的那一轮：沿用现有 `loop` notice（已含「轮次 / 策略 / 已完成轮次」回灌），指令末尾加 `【重试说明】上一轮因进程重启中断…`；模型侧的 `vars.loop.enabled` 仍由「本轮带 loop 指令」决定（不靠内存 `loopMode`）。
- 提示卡：
  - 收起态文案区分：「上次还有 N 项没跑完（其中 M 个循环会话）」。
  - 展开态每行：`[复选框] 标题 [Loop · 第 N 轮 · 策略名] [N 条] [静了多久]` + 右侧处置下拉（续跑循环 / 转普通 / 不恢复）。
  - 提交文案：`恢复已选的 N 项` 不变。
- 旧数据：无 `agent_loops` 行的房间完全走现有路径；`recovery.list` 不给 `loop` 字段。

### 6. 崩溃窗口清点（设计验收用）

| 崩溃时刻 | 盘上事实 | 重启后 `list` | 选「续跑循环」 |
|---|---|---|---|
| armed（选了 Loop 未发消息） | `agent_loops mode=loop status=armed` | 列入（loop armed） | 只恢复模式（不跑轮） |
| 第 N 轮运行中（LLM/工具在跑） | delivery working + open turn + `agent_loops active N` | 列入 | 收口旧轮 → 重投第 N 轮 notice |
| `loop_report` 受理、下一轮已入队 | delivery pending + `agent_loops active N+1` | 列入 | 重投第 N+1 轮 |
| `loop_report` 受理、下一轮尚未入队（极小窗口） | `agent_loops active N` + 已受理标记（需把 `accepted` 也写入快照或依 `turn.end` 结算） | 列入 | 按 policy 用已存 result 推进 / 重跑第 N 轮（实现时在 `agent_loops` 加 `pending_report` JSON 或先写 next 再落 loop 收口） |
| 轮结束未报 loop_report（`settleLoopOnTurnEnd` 前） | `agent_loops active N`，无 pending | 列入 | 重试第 N 轮（retries+1） |
| `finishLoop` 已落 | `agent_loops ended`，无 pending | 不列入 | — |

> 第 4 行的实现约束：`acceptLoopReport` 里「先 enqueue 下一轮（写 notice/delivery/agent_loops），再返回受理」——把窗口缩到「写完 notice 前崩溃」，此时仍是第 N 轮 working + open turn，落在第 2 行路径（重跑第 N 轮，不丢）。不引入额外 `pending_report` 状态。

### 7. 测试

- `entity-runtime`：`agent_loops` 落库/还原（armed / active / 重启后 `loopState()` 与 `vars.loop`）；各崩溃窗口恢复（上面表格 2–5 场景，mock 模型）；硬约束（人插话 / ask / paused）在 resume-loop 下仍停；策略被删 → blocked。
- `apps/diy2/tests/recovery.test.ts`：`list` 返回 `loop` 字段（active/armed 均列、ended 不列）；`run` 三种 choice 的效果与幂等。
- `migration`：新增建表迁移的 up/down。

## u38 —— 恢复提示横条在重连后自动出现（不是 loop 特有）

**根因**：`RecoveryNotice` 只在挂载时拉一次 `diy2.recovery.list`，并把结果缓存进模块级 `view.cached`；后端重启后页面没刷新 → StreamHub 会自己重连（`chat-transport-rpc/src/hub.ts` 的退避循环），重开话题、聊天流收到 `ready` 会补拉快照，但**没有任何人通知 RecoveryNotice 再拉一次 `recovery.list`**。所以提示条只在整页刷新（模块状态重置 → 重新挂载拉取）后才出现。

**修法（小、单一职责）**：
1. `StreamHub` 在每次 WS 建连成功 / 断开时回调「连接状态」（`onConnectionChange(listener)`，初连与重连都发）；`RpcChatClient` 暴露 `subscribeConnection(listener)`（`ChatClient` 上加可选方法，旧客户端忽略）。
2. `RecoveryNotice` 在 `useEffect` 里订阅连接状态：`connected=true` 时重新调 `diy2.recovery.list()`；拿到非空清单 → 更新 `view.cached` / `checkedChats`（保留用户已勾选项，新增的默认勾上）并按 `DISMISS_KEY` 指纹重判是否跳过；拿到空（同进程已发过 / 真没有）→ 保留现状，不清已有清单。
3. 初次拉取失败（后端还没起来）也不需要额外轮询：第一次连接成功的回调会重试。
4. 另一个必须澄清的小坑：`recoveryServed` 是**每进程一次**——同一次进程内断线重连再拉会得到空清单（正确）；**重启后的新进程** `recoveryServed` 归零，重连后能拿到清单。这条要在测试里钉住。

**验收**：lab 起实例 → 页面打开不关 → 杀掉并重启后端（同端口）→ 不刷新页面，提示卡自动出现；点击「恢复已选」照常工作；`recovery.list` 同进程重复调用仍返回空。
