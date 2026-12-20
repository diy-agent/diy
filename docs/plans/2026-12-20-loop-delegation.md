# Loop 委派：bot 自动起一条循环（agent → 另一任务 bot）

> 状态：草稿（u46 设计稿 · 待评审；实施另行开批）

## 0. 一句话

把「起一条 loop 委派」从**bot 假扮人走 `chat.chat` 发 `/loop:` + 先 `setLoopMode` arm + `ask` 求人代发**，变成一条 bot 可调的明确入口；同时把 Loop 模式从进程内存态收成权威账，让「armed 的 Loop 模式在任何入口都生效」，并把循环结局回执给委派方。

## 1. 观测：现在实际怎么跑的

### 1.1 成功的一次（#143 → #52，2026-12-20）

| 步 | 事实 | 证据 |
|---|---|---|
| 0 · 底稿 | 写 `~/git/diy/quant/docs/agent-sdk-simplify.md`（删/改清单 + 验收 + 明确不做） | — |
| 1 · 建模式 | `api.loopModes.save` → `mode-39070e`（文本策略「开发→自审→回报→等确认」） | #143 turn 11 |
| 2 · arm | `chat.setLoopMode({ id:#52, mode:'loop', policyId:'mode-39070e' })`（**内存态**） | #143 turn 11 |
| 3 · 起轮 | `ask` 问人「谁发起手消息」→ 选「我代发」→ `chat.chat({ id:#52, text:'/loop:mode-39070e 任务：…' })`（署名 human「我」） | #143 seq 203484 / 203614 |
| 4 · 3 轮 | turn 10 开发（`loop_report` round 1）→ turn 11 自审（round 2）→ turn 12 `post_message` 回报 #143 + `loop_report complete` | #52 seq 203906 / 203942 / 203948 |
| 5 · 自动收尾 | 循环结束回 normal，notice「已完成并回报…」 | #52 seq 203949 |
| 6 · 后续 | #143 复核 → `post_message` 下 PR/merge 指令（普通轮 turn 13/14）→ diy PR #1163、quant PR #62 | #143 → #52 |

当晚 #143 turn 19 一口气派了 #153 / #154 / #155 / #156：#153 / #154 / #155 都 `setLoopMode` + `chat.chat` `/loop:mode-39070e …` 起循环成功（各有 turn 1 + `【原始消息】` notice，正在跑）；#156 等 T1。

### 1.2 失败与摩擦

1. **armed 的 Loop 模式没生效 → 普通轮撞 200 步上限（#150）**
   - turn 2 首条 session message 的 `vars.loop` 是 `mode: loop` / `enabled: false`；chat_entries 无 loop notice；跑 200 步 → `max-steps`（`pkgs.ts/agent/agent/src/agent.ts:247` 的 `DEFAULT_MAX_STEPS=200`），notice「这一轮撞到步数上限（200 步）先停下」。
   - 根因：人「回答提问」走 `asks.answer → gate.answer → settleAsk → this.say()`（`pkgs.ts/agent/entity-runtime/src/bot-runtime.ts:1568`），不经过 `chat.chat` 的 loop 分支（`apps/diy2/server/app.ts:2707`）→ 没起循环轮。
   - 同样形态（`mode: loop` + `enabled: false`）的会话：#51 / #100 / #106 / #127 / #139 / #144 / #150（查 `agent_session_messages.search_text LIKE '%mode: loop%' AND '%enabled: false%'`，2026-12-20 20:25 时点）。
   - 已记账：u45（批 18）。
2. **起循环入口只有 `chat.chat`（人的入口）**
   - `post_message` 走 `target.say({ kind:'bot' })` → 普通轮（`vars.loop.enabled=false`），调 `loop_report` 会报错（skill §4.1）。
   - 委派 bot 只能调 `chat.chat`：署名固定 human「我」→ skill 里要先 `ask` 让人同意代发（多一轮人机往返，时间线上也看不出是 #143 派的）。
3. **`setLoopMode` 与 `/loop:` 割裂且冗余**
   - `/loop:<id>` 命令路径自己就会设 `loopMode='loop'`（`bot-runtime.ts:3121`），不依赖 arm；skill 却仍要「先 setLoopMode 再 chat.chat」。
   - arm 悬着时，别的入口消息要么不起轮（#150），要么按 arm 的策略起轮——「模式」和「这一轮是不是 loop」混在一个内存字段里。
4. **Loop 状态是内存态**
   - `loopMode` / `loopPolicyId` / `loops: Map` 都是 `BotRuntime` 的字段（`bot-runtime.ts:496,500`）：重启回 normal；armed 也丢。
   - `docs/plans/2026-12-20-loop-restart-recovery.md` 的 `agent_loops` 表尚未实现。
5. **回执闭环靠软约束**
   - 循环结束（complete / blocked / 重试耗尽 `MAX_LOOP_RETRIES=2`（`bot-runtime.ts:216,3305`） / handoff）只在被派房间落 notice；委派方没有推送，只能等 `post_message` 或人转述。
   - 自定义文本模式 `allowModelComplete: true`：模型不回报直接 `complete` 也能停（模式文本里只能写软约束）。
6. **模型侧小摩擦**
   - #52 两轮各第一次 `loop_report` 漏必填 `status`（只给 summary/next）→ `AI_InvalidToolInputError`（`agent_session_messages` seq 128695 / 128732）→ 重调一次成功。

## 2. 设计

### 2.1 统一入口：bot 一条调用起 loop 委派

目标：bot 派活**一条调用**完成「选模式 + 起第 1 轮」，不假扮人、不用 `ask` 代发确认。

- 形状（二选一，**推荐 A**）：
  - **A · `post_message` 带 `loop`**：`post_message({ to, text, loop?: { policyId?: string } })` —— 带 loop 时走 loop 投递而不是普通 say：按 `startLoop` 同一条路径建第 1 轮（`notice kind='loop'`、`vars.loop.enabled=true`、pending delivery 落库）；时间线落一条**委派条**（作者 = 调用 bot，不冒充「我」）。
  - **B · 新 RPC `chat.delegate({ to, policyId, task, from })`**：显式语义 + 返回值（round / 拒绝原因）；`post_message` 不变。
- 两种都带：**第 1 轮 notice 自动注入委派方**（「委派方：<chatId / 房间号>；回报：`post_message` 到 <chatId>」）—— 模式文本不再写死 chatId。
- 拒绝/边界：
  - target 房间非 active、policy 不存在 → 返回错误（不静默）。
  - 目标房已有 loop 在跑 → 默认**拒绝**（要接管须显式 `replace: true`）；现在 `setLoopMode` + `chat.chat` 是静默覆盖（`startLoop` 里 `exitLoop('被新循环接管')`）。
  - 一房一 loop 不变。
- 不做：不扩 `/loop:` 命令语法（命令留给人的输入框）。

### 2.2 Loop 模式口径收口（修 #150 类）

- 判据沿用 12-19 定下的：「是不是 loop 轮」只看**这一轮投递项**（`notify.kind === 'loop'`）；`vars.loop.enabled` 跟着它走。
- 修入口：把 `chat.chat` 里「`mode==='loop' → startLoop`」那段挪进 `BotRuntime` 层（或共用 helper），**所有把人的消息投进房间的入口**走同一判据（`asks.answer → settleAsk` 等）→ 与 u45 同题，实施时一起做。
- 更干净的可选口径（建议人拍板）：**取消全局 armed**——
  - 「Loop 模式」不再是等消息的内存状态：UI chip 选的是「下一条消息按哪个 policy 起循环」（一次性），发送时把 `loopPolicyId` 带进 `chat.chat`；`setLoopMode` 只作 UI 默认值，不参与服务端起轮。
  - 好处：没有「armed 等消息」这个中间态 → 重启丢状态 / 别的入口绕过都不存在；`loopState().mode` 只剩「有 loop 在跑」。
  - 影响面：`LoopModeChip`（`pkgs.ts/ui/entity-chat/src/components/LoopModeChip.tsx`）、`chat.setLoopMode`、`loopState()` 快照。

### 2.3 状态落账（持久化）

- 按 `docs/plans/2026-12-20-loop-restart-recovery.md` 落地 `agent_loops`（一房一行）：含 `status`（active / interrupted / ended）、`policy_id`、`round`、`state_json` …
  - 增列 `by_chat_id` / `by_bot_id`（委派方）→ 重启后能说清「谁派的、第几轮」。
  - 若 2.2 取消 armed：表只记「有循环在跑 / 最后结局」，不收 armed 行。
- 恢复清单（`recovery.list`）按这张表列 loop 项（设计稿已写）。

### 2.4 结局回执（闭环）

- loop 结束（complete / blocked / 重试耗尽 / handoff）时，若由委派发起：**自动往委派方房间回一条**（`post_message` 同款 bot 消息，一次性）：`{ status, rounds, summary, lastNext?, reason? }`。
  - 委派方不用轮询、不用人转述；被派 bot 失败也能被看见。
- 可选：`loop.list` RPC —— 活跃循环清单（房间 / 轮次 / 策略 / 委派方 / 最近进展），给人看进度，也省得委派方翻 `chat.history`。

### 2.5 skill 与模板同步

- `~/.agents/skills/dev-loop-subagent/SKILL.md`：改成「第一步直接 `post_message(loop)`（或 `chat.delegate`）」；删「先 `setLoopMode`」「`ask` 代发」「模板写死 chatId」。
- 模式文本的 `loop_report` 示例写全字段（`status` 必填：continue|complete|blocked + summary + next?），减少 #52 那种缺字段重试。

## 3. 分期（建议）

| 期 | 内容 | 对应账 |
|---|---|---|
| **P0** | 修「各消息入口进入 armed loop 房不起循环」（#150/u45）；一条调用起 loop 委派（2.1 A 或 B）；委派条可见 + 第 1 轮 notice 带委派方 | 新开实施批 |
| **P1** | `agent_loops` 落账 + 启动还原 + 恢复清单 loop 项；armed 口径收口（保留或取消） | 接 `2026-12-20-loop-restart-recovery.md` |
| **P2** | 结局回执给委派方（缺省开/关待定）；`loop.list`；skill 更新 | 新开实施批 |

## 4. 待确认（请拍板）

1. 起轮入口选 **A `post_message` 带 loop** 还是 **B 新 RPC `chat.delegate`**？
2. armed 的 Loop 模式：**保留**（修各入口）还是 **取消**（发消息时带 `loopPolicyId`，模式只剩 UI 默认）？
3. 结局自动回执：默认开还是默认关？
