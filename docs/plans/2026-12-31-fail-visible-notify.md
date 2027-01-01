# 失败可见与通知：轮次可见失败 / ask 升级 / 激活通知合批（Work #331）

> 状态：定稿
> 出处：2027-01-01 用户复盘（#321 事故：turn 208 静默失败 4h49m、ask 卡 3h45 没人看、5 条 job 通知各起一轮）

## 0. 结论

| WorkItem | 做法 |
|---|---|
| u1 轮次异常结束可见 + 可续跑 + 休眠知情 | 异常结局 → 实例级 **alert**（`ActivityFrame.alerts`）+ `/metrics` 计数 `diy_turn_outcome_total`；失败轮**总有「继续」重试入口**（没有人类发言时重发「继续」）；服务端心跳检测**睡眠 / 时钟跳变** → 醒来主动对账（待答 / 在跑 + 重播 ask）|
| u2 ask 升级 + 待重启 | 服务端每 60s 扫 `chat_asks` pending：5m → level 1 提醒；15m → level 2 强提醒；之后每 30m 重复；「合入后待重启」就是普通 pending ask（`chat.pendingRestart` 落卡），走同一套升级 |
| u3 激活类通知合批 | `BotRuntime` 通知队列 + 300ms 窗口：窗口内多条激活通知合为**一轮一条**结构化消息（`notify.kind='batch'` + `sources[]`），单条保持原形状 |

**知情在服务端（core server），页面只是显示器**：提醒挂在实例级活动流上，页面收到带新 `id`
的 alert 就弹 OS 通知（`AlertNotifier`）。页面被冻结 / 没开，服务端照样对账与记录，重连首帧快照补齐。

## 1. u1：轮次非正常结束

- **可见失败**：`turn.end` 的异常结局（`error` / `unknown` / `stalled`）→ `alerts.ts`
  `alertForTurnFailure` → `ActivityFrame.alerts` → UI OS 通知；同时记
  `diy_turn_outcome_total{outcome}`（失败率 = 非 `completed` 占比）。
- **可续跑**：失败轮页脚的「重试」按钮不再只在「找到上一句人话」时才出现 ——
  同一轮没有人话（通知 / worker 房间触发的轮）时重发 `继续`（`CONTINUE_TEXT`）。
  在轮内自动重试（`retry-policy`，5 次退避）不变。
- **离线 / 睡眠知情**（借鉴 xx `page-visibility` 的「core 知情 + 激活」）：
  `wake-watch.ts` 用**心跳真实间隔**检测睡眠 / 时钟跳变（> max(60s, 3×心跳)）；
  醒来后 `reconcileAfterWake` 遍历已激活房间：有事的房间落一条系统条目（待答 N / 在跑 K），
  重播待答 `ask` 帧，并立刻跑一次 ask 升级扫描。
- 边界：不自动改写运行态（在跑的轮由 `StallWatchdog` 兜底收尾）；网络断连恢复暂未做独立探针
  （同一套对账接口可复用）。

## 2. u2：ask 超时升级 + 待重启（D1 + D3 统一）

- 判据在 `ask-escalation.ts`（纯函数 + tracker；服务端无持久化状态，重启后按等待时长重算）。
- 扫描器 `mountAskEscalationLoop` 每 60s 读 `store.reads.pendingAsks()`；升级 → alert
  `ask-escalated:<chatId>:<askId>:L<n>`（level 2 = `urgent`，UI 通知 `requireInteraction`）。
- 已答 / 已撤的 ask：对应提醒从账本清掉（不再提醒一个不存在的问题）。
- 「待重启」：`chat.pendingRestart({ id, commit?, note? })` 在指定房间经 `AskGate` 落一张
  pending ask（选项：我去重启 / 稍后再说）。它就是普通 ask —— 同一张卡、同一套扫描 / 升级。
  重启仍只能人手动（`rule/dev` 与 `dev-flow-pr-review` 的口径不变）。

## 3. u3：激活类通知合批

- `BotRuntime.enqueueActivation` 按 bot 攒条目，`notifyBatchMs`（缺省 300ms）到点 flush：
  同一轮（`turnFor`）一条 `notice` + 一条 `engine.post`：
  - 单条：保持原 `notify`（如 `job-done`，UI 仍画作业卡）；
  - 多条：`notify = { kind: 'batch', count, sources: [{ kind, text, at }] }`，
    条目 `data.kind = 'notify-batch'` + `count/sources`（模型信封 `notify` 段同形）。
- `notifyJobDone` 不再每次 `newTurn`（5 条 job 通知各起一轮的根因），改走队列。
