---
desc: 五个状态机各自的真源：投递 / 轮 / 相位 / 生命周期 / 提问 / 结局，谁权威、谁兜底、读端只走哪一条
updated: 2026-12-12
---

## 一句话

**六条轴、六个所有者，互不复制。** 「这个 bot 现在怎么样」是六件不同的事，任何一处想回答它，只能读那张表里写的真源；两处都算就是两份真相，迟早对不上。

| 轴 | 所有者（真源） | 回答什么 | 崩溃兜底 |
|---|---|---|---|
| 投递 | 表 `deliveries.state` | 这条消息送到没有（pending / working / delivered / failed） | 表就是持久化的那一份；重启**不再自动续跑**（2026-12-16 起缺省 `--resume off`），由恢复清单列出「上次重启断掉的」让人勾选才 `recover()` |
| 轮（跑到一半） | 内存 `TurnEngine.activeTurn` + 受体 `BotRuntime.currentTurnOf` | 这一轮什么时候开始的、还在不在跑 | 表 `turns.ended_at IS NULL` —— **只有**构造与重启续跑读它 |
| 席位相位 | 派生 `botPhaseOf()`（`protocol/bot-phase.ts`） | 此刻最要紧的一件事（running / asking / needs-attention / idle） | 不落库；重启后由下面几项重新投影 |
| 生命周期 | 表 `bots.state`（active / paused / stopped） | 这个 bot 能不能被叫醒 | 表 |
| 提问 | 表 `asks.state` | 问了没答、答了没 | 表（`AskGate.restore()` 从表恢复 pending） |
| 上一轮结局 | 派生 `outcomeOfFact()` ← `entity_items` | 上一轮是怎么结束的（正常 / 出错 / 中断 / 卡住） | items 在库里，重启能重投影 |

## 轮的「两份」怎么分工（最容易误读的一条）

- `BotRuntime.currentTurnOf` 是**分配点**：`turnFor(botId)` 在这里发号（`turnSeq` + `turnId`），一条消息只要被安排进某一轮，它就已经存在。它是轮的唯一权威。
- `TurnEngine.activeTurn` 是**跑起来的标记**：`begin()` 置位、轮结束清空。`session.currentTurn` 只回答「这个 session 此刻有没有在跑」，不回答「这一轮叫什么」。
- `turns.ended_at IS NULL` 是**崩溃兜底**：进程死掉之后，内存两张表都没了，只有它能回答「哪一轮没收尾」。所以它只被两处读 —— `BotRuntime` 构造时的 `reportOpenTurns()`（有残轮才继续付读日志的钱）与崩溃续跑时的 `settleOpenTurn()`。**UI / 状态面板一律不读它**（读了就会与内存那两份打架：库里还没收尾 = 内存里早就不在跑了）。

## 与 `busy` / `hasWork` 的关系

`TurnEngine.busy` 只看 `running`（`pump()` 里才置位），`hasWork` = `running || queue 非空`。**判断「这条消息该并进当前轮还是新开一轮」必须用 `hasWork`** —— 用 `busy` 会在 `post()` 到 pump 起的那个缝里多开一轮（2026-12-05 真机事故）。`busy` 的收口在 u262（收成一个快照）。

## 判据

`rg 'openTurns\('` 只出现在 `bot-actor.ts` 的两处恢复路径（构造 `reportOpenTurns` / 续跑 `settleOpenTurn`）与测试里 —— 出现第三处就要问「这是不是又在算一份」。
