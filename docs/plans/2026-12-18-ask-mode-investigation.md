# 调研：dsh / opencode / pi 的 ask 处理，以及我们「ask 后继续执行」模式是否有问题

> 状态：候选

- 日期：2026-12-18
- 三方源码（`~/git-ref`，调研前已更新到最新）：
  - dsh `deepseek-harness` `9e7a095561`
  - opencode `67775eb2b7`
  - pi `2d0a8dbbc`
- 我们自己的实现：`pkgs.ts/agent/chat-tools/src/ask.ts`（工具回执）、`pkgs.ts/agent/entity-runtime/src/ask.ts`（AskGate：pending / 过期 / 作答投递）

## 结论（TL;DR）

**模式有问题，但问题不在「不阻塞」本身，而在我们只做了「立即返回 pending」这一半：**
没有「必须等答案」的能力，pending 还会随 owner 新开一轮而过期，答案也没有结构化关联回原提问。

1. 三方都是**默认阻塞**：ask 工具在 `execute` 里 await 用户回答，回答作为 tool result 返回模型后才继续下一步。
   - dsh 额外提供 opt-in 的 `timed` 模式：默认等 120s，超时返回结构化 `{ pending: true, callId }`，**问题仍然可答**；迟到答案作为 `answer_to_pending_question`（带 `callId` + 原题）的消息进来，能唤醒已关闭的 session。`timeout: -1` 表示无限等（必须等）。
   - dsh 的出厂 preset 仍是**阻塞模式**；timed 是显式配置。
   - opencode、pi 一律阻塞，没有「超时后继续」模式。
2. 我们是**永远不阻塞**：`ask` 立刻返回「提问已展示给用户」，模型可以继续做不依赖该决定的工作或直接结束本轮；回答以后是一条普通用户消息（`回答提问「…」：…`）。
3. 生产数据（`~/.diy2/diy2.db`，截至 2026-12-18）显示副作用是实打实的：
   - 677 条 ask：answered 385（56.9%）、**expired 150（22.2%）**、cancelled 137（20.2%）、pending 5；
   - 150 条过期里 **146 条原因是「提问者已开启新一轮」**——因为不阻塞，模型跑完/用户发了别的消息/别的 bot 或 job 又唤醒了它，卡片就作废；
   - **160/677（23.6%）** 的 ask 在用户作答之前，同轮又跑了工具，共 **1599 次工具调用**（其中 **41 例含 write/edit**）；最大单例 ask 之后先跑了 114 个工具（该 ask 最终 expired）；
   - 作答等待中位数 368s（6.1 分钟），最长 20h；385 条 answered 里 374 条（97%）是**新 turn** 才回来（只有 11 条在同一轮 step 边界 steer 进来）。

## 三方怎么处理 ask

| | dsh | opencode | pi |
|---|---|---|---|
| 工具/入口 | `ask_user_question`（`packages/interaction/tool-ask-user`）+ `ctx.userQuestions` 服务（`packages/interaction/user-questions`） | `question` 工具（`packages/core/src/tool/plugin/question.ts`）→ `Form.Service`（`packages/core/src/form.ts`） | 核心没有内置 ask；`examples/extensions/question.ts` / `questionnaire.ts` 注册的 `question` / `questionnaire` 工具（依赖 `ctx.ui.custom`） |
| 等待方式 | **默认阻塞**：`execute` 里 `await ctx.userQuestions.ask(...)` 直到回答/取消；`mode: timed` 时 `askTimed` 等默认 120s，超时返回 `{pending:true, callId, message}` | **阻塞**：`execute` 里 `forms.ask(...)` 等 `Deferred` 直到 reply / cancel；无超时（pending form TTL = ∞） | **阻塞**：`execute` 里 `await ctx.ui.custom(...)` 直到用户选择/输入/Esc；`executionMode: "sequential"` |
| 超时/继续 | 阻塞式无超时（可被 signal abort）；timed 超时后允许「继续做独立工作」，但明确 **pending ≠ skip ≠ permission**，问题保持可答 | 无超时；非交互/带 message 的 cancel 作为 tool failure 反馈给模型，让模型继续；普通 dismiss 用 `CancelledError` die 掉（不是模型可见 tool 输出） | 无超时；Esc 取消会返回 `text: "User cancelled the selection"` 作为普通工具结果，模型继续 |
| 回答如何回到模型 | 阻塞：直接作为 tool result（JSON `{answers:[...]}`）；timed 迟到：用户消息 `source.kind = 'user-question-reply'`，正文 `kind: 'answer_to_pending_question', tool, callId, questions, answers`，经 `agent.steer` 进入；可唤醒已关闭 session 的 root agent | 直接作为 tool result（`User has answered your questions: ...`） | 直接作为 tool result（`User selected: ...` / `User wrote: ...`） |
| 关联/持久性 | 有 `callId` + `userQuestions` projection（从 tool call / result / reply 派生，重启可恢复；answered 可重新配对） | 用 form id / `metadata.tool` 关联；form 状态在内存 cache（settled TTL 10 分钟） | 单次工具调用内完成，无跨轮 pending |
| 取消/过期 | 阻塞式靠 signal abort；timed pending 不因新 turn 过期，等用户答或 session 结束；`answer` RPC 明确不放弃问题 | `forms.cancel(id, {message?})`；无自动过期 | Esc → 取消结果回给模型；无跨轮状态 |
| 子 agent 限制 | 只有 root agent 可问（`DELEGATED_CALLER` 拒子 agent） | `permission.assert(action:"question")` 走权限门 | `ctx.mode !== "tui"` 直接报「UI not available」 |

要点：dsh 的 timed 是「**阻塞优先 + 可选的超时后继续**」，且**pending 期间问题一直可答、答案带 callId 精确挂回**；opencode / pi 则完全阻塞。没有一家是「调用即成功、问题可被新 turn 冲掉」的。

## 我们当前实现

- `ask` 工具（`pkgs.ts/agent/chat-tools/src/ask.ts`）：
  - 不阻塞：调用立刻返回回执「提问已展示给用户」「不会阻塞你：本轮可以照常结束」「用户作答后会以一条新的用户消息到来（回答提问「…」：…）」「现在可以继续做不依赖这个决定的部分；没有别的事就直接结束本轮」。
  - **没有** `wait` / `timeout` / `must_wait` 一类参数——模型无法表达「这一步必须等答案」。
- AskGate（`pkgs.ts/agent/entity-runtime/src/ask.ts`）：
  - 每个成员同时最多 1 张未结（新提问直接把上一张标过期）；
  - **`expireFor(owner)`：提问者开启新一轮（turn.start）时未结提问全部过期**（理由：它已经读到新消息、可能已经重新提问）；
  - 回答走 `settleAsk` → 以普通用户消息说给 owner（如果正在跑，就在下一个 step 边界 steer；空闲就开新 turn）；没有结构化的 `callId` 回连（文字里只有题干/答案）；
  - 已落库、重启可恢复 pending。

## 生产数据调查

数据源：`~/.diy2/diy2.db`（只读）`chat_asks`（677 行）+ `chat_entries` 中 `type='tool' && data.name='ask'`。统计方法：对每条 ask 找同轮后续 item，以 `settled_at` 为界区分「作答之前」。

### 状态分布

| state | 条数 | 占比 | 说明 |
|---|---:|---:|---|
| answered | 385 | 56.9% | 其中 374 条回答落在**新 turn**，11 条同 turn steer |
| expired | 150 | 22.2% | 146 条 `owner 已开启新一轮`，4 条同成员再问取代 |
| cancelled | 137 | 20.2% | `提问已被撤回`（用户点撤回 / 批量取消 ask） |
| pending | 5 | 0.7% | 还在等 |

### 作答之前模型继续干活的情况

- 677 条 ask 中：**160 条（23.6%）** 在用户作答之前同轮又跑了工具（≥1 次）。
- 这些窗口里共 **1599 次工具调用**：
  - 分布：1 次 53 例、2 次 23 例、3-4 次 23 例、5-9 次 22 例、**≥10 次 39 例**；
  - 工具种类：`bash` 1179、`edit` 135、`journal` 95、`unit_update` 61、`write` 42、`job` 27、`read` 22……；
  - **41 例包含 `write` / `edit`**（用户还没回答，模型已经改了文件）。
  - 极端案例：`ask-mwy71zck-1`（expired）前 114 次工具、`ask-mxfgcbjq-1`（expired）103 次、`ask-mwvlbzpy-4`（answered）102 次。
- 等待作答时间（answered）：中位数 **368s**（6.1 分钟），最长 20.18 小时——不阻塞确实换来吞吐，但也意味着「靠用户很快回答」的假设经常不成立。

### 哪些是真正的问题

1. **无法表达「必须等」**：工具 schema 只有「问了」，没有阻塞/等待语义。模型在问「要不要重启 / 选哪个方案」之后会按自己的判断继续推进（23.6% 的 ask 真的继续跑了工具，41 例还写了文件）。语义上「需要你决定才能继续」被降级为「顺带告知你一声」。
2. **pending 会因新 turn 蒸发（22.2% 过期，其中 96.7% 是 owner 新开一轮）**：模型结束本轮后只要再来一条消息（用户说别的 / 另一个 bot `post_message` / job 通知等），同一成员的未结 ask 直接过期，用户之后再点就点不了了；而 dsh 的 timed pending **不因新 turn 过期**，迟到答案带 `callId` 精确挂回并唤醒 session。
3. **回答与原提问没有结构化关联**：回答是普通用户消息（`回答提问「…」：…`），没有 `callId`。模型要靠题干文字对齐；一轮里问过多次（或前一张已过期）只能靠文本猜，dsh 用 `answer_to_pending_question` + `callId` 规避了这一点。
4. （轻）回执把「已展示」报成成功 tool 结果，而 dsh timed 的 pending 明确声明「这是 pending，不是 skipped answer，也不是 permission」。我们的回执文字虽有「不要替他猜答案」，但和「工具调用成功」的信号混在一起，缺强约束。

## 建议（本次只调查，不改代码）

- 参考 dsh：给 `ask` 增加显式等待模式——默认/可配的阻塞等待（或 `timed` 等 N 秒后返回 pending），模型可传 `timeout: -1` 表示必须等；
- pending 不随 owner 新 turn 过期：保留为「可答」，迟到回答以带 `callId` + 原题的结构化消息回到模型（并主动唤醒空闲/已关闭的 session）；只有显式撤回 / 新 ask 取代 / 容器关闭才失效；
- 若暂时保留「永不阻塞」，至少在回执里用强约束说明「在得到回答前不要推进依赖该决定的工作」，并给 UI 一个「已过期」以外的兜底（或允许用户答过期卡片，作为用户消息补投）。
