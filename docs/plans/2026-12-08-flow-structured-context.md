# flow（工作流）的结构化上下文：现状、缺口与代价（2026-12-08）

> 状态：**候选**（2026-12-08，账本 u11）。方法：不看印象、逐条沿代码读，并用生产库 / lab 会话日志做实测核对。
> 一句话：flow 阶段 bot 的 system 里**有**「本阶段职责」，但**没有**任何 run 级状态（第几段 / 共几段 / 验收清单 / 打回原因 / 轮次）；
> 这些信息全部挤在一条启动时发一次的**自由文本**消息里，且其中两处（标题、验收项）在真实数据里本来就是残缺的。

## 0. 先说清「不足」这个词落在哪

用户的原话是「新加入的 flow 功能是否在结构化上下文上有所不足」。拆成三问，逐个用代码回答：

| 问 | 答 | 依据 |
|---|---|---|
| 阶段 bot 知道自己**要干什么**吗？ | **知道** —— 阶段职责经 `profile.instructions → persona → system` 进上下文 | `pkgs.ts/agent/protocol/src/room.ts:48`（`botOfProfile` 的 `persona: role.instructions`）、`apps/diy2/server/flow.ts:533`/`679`（`instructions: stageInstruction(stage)`）、`pkgs.ts/agent/entity-runtime/src/agent.ts:200`（`instructionsOf` 把 persona 拼进 system） |
| 它知道自己**走在流程的哪一步**吗？ | **不知道** —— run 级状态一个字都没进 system，只在一条启动消息里 | 见 §2 |
| 它知道**什么算做完 / 上一步为什么被打回**吗？ | **多数情况不知道** —— 10 条历史 run 里 6 条没有验收项；打回原因只在一条飘着的聊天消息里 | 见 §3、§4 |

所以「不足」不在「没给职责」，而在**「run 的状态没有变成结构，只变成了一段一次性散文」**。

## 1. 实测：一个 flow 阶段 bot 的请求长什么样

`chat.requests` 读 `fl-01a25396-room` 的 `/dev` bot（turn 418，`bot-fl-01a25396_dev`）：

| 段 | 字节 | 内容 |
|---|---|---|
| system | 39,449 | 3 个 chunk：身份（38,102，含 persona 与 AGENTS.md 链）/ `read_image` 提示 / `run_code` 提示 |
| tools | 20,040 | 通用工具表 + `submit_step_result` |
| messages | 1,315,099（263 条） | 对话历史 |

拿同一个数字和别处比一下就知道问题在哪：**system 里与 flow 相关的字节 = 一行「本阶段职责」（几十字节）**，
而它对应的 run 在库里是一条有 title / doc / acceptance / stage / round / history 的完整记录。

## 2. 缺口一：run 级状态没有进 system（`room.data` 有投影，但没人投给模型）

- run 的全部可见状态已经算好了：`flowRoomData()` —— `pkgs.ts/agent/entity-runtime/src/flow.ts:501`
  产出 `title / runId / status / reason / gear / currentStage / currentStageName / stageIndex / stageTotal / round / acceptanceTotal / acceptanceDone`。
- 它被推到 `room.data`（`apps/diy2/server/flow.ts:704`），**界面**读它 —— 侧栏、面包屑、进度胶囊都在用。
- 但模型侧的房间上下文里，`room` 这一节只投成员：
  `pkgs.ts/agent/entity-runtime/src/system-context.ts:286`（`roomProvider`）返回 `{ members: { roomId, name, list } }`，**没有一个字段来自 `spec.data`**。
- 更彻底的一点：`system-context.ts:367`（`roomProviders`）整套 provider 里**没有 `flow` 这一节**，
  而 `units` 只对 `task` 房投（`room.ts:1710`）、`task` 节只在 `spec.type === 'task'` 时返回（`system-context.ts:340`）、
  `worktrees.self` 也只认 task 的 `number`（`system-context.ts:320`）。
  于是 flow 房是整个体系里**上下文最薄**的一种房间：它既不是 task 房（没有任务简报 / 账本），也不是 project 房（没名字之外的东西）。

**代价**：模型不知道「我是第 2 段，共 5 段」「这条 run 被打了 2 次回」「验收项 3 条过了 1 条」。
这些恰恰是判断「该收尾还是该继续挖」的依据；拿不到，就只能靠正文自我叙事 —— 而正文不产生状态。

## 3. 缺口二：验收项缺席时是「无声的」

`promptOf()`（`apps/diy2/server/flow.ts:978`）拼的提示词里，验收项那一段是有前提的：

```ts
if (run.acceptance.length > 0) {   // flow.ts:983
```

验收项为空 ⇒ **整段不出现**，而提示词末尾仍然写着「结束时必须调用 submit_step_result」。
代码自己承认了这条（`flow.ts:1355` 的注释：「bot 只被告知『必须交结论』，不知道『什么算做完』」），
并在起跑时补一条「这个 run 没有验收项」的系统通知 —— 但那也是**一句话**，不是结构。

**实测**（生产库 `~/.diy2/diy2.db`）：

```
select id, acceptance from flow_runs;
→ 10 条里 6 条 acceptance = '[]'
```

也就是**多数** run 的阶段 bot 从来没拿到过「什么算做完」。这不是模型能力问题，是输入缺了一半。

## 4. 缺口三：阶段之间不传产出，打回原因不进下一轮提示

- `promptOf()` 只读三样：`run.doc` / `run.acceptance` / `stageInstruction(stage)`。
  **不读** `listFlowStepRuns()` 的 `output`（`flow.ts:1560` 处 reject/pass 时写进去了 `{ value: { verdict, reason } }`）。
  于是「评审」阶段看不到「实现」阶段交了什么，只能自己去 diff / 翻聊天记录；
  「实现」被打回重做时，也拿不到「评审说哪里不对」——那句原因只落在 `run.history` 和一条聊天消息上。
- 打回原因实际走的是 `saySystem()`（`apps/diy2/server/flow.ts:1635`），带 `scope: 'ui'`（`apps/diy2/server/app.ts:625`），
  本意「只给人看」。但 `toMessage()`（`pkgs.ts/agent/entity-runtime/src/room-log.ts:104`）只按 `kind` 分支、**不看 `scope`**，
  而 `say()` 落条目时 `kind` 恒为 `'say'`（`room.ts:618`）—— 所以这条「只给人看」的消息**会**作为一条普通聊天消息进模型上下文。
  它进了，但是以「[工作流] …打回…」的散文形式，不在 system、不在下一轮 `promptOf`、也没有字段可引用。
  （「`ui` 语义与实现不符」是已记过的缺陷，见 u9/journal；这里只记它对 flow 上下文的后果。）

**代价**：每一阶段都在「重新发现上下文」。这也解释了为什么阶段 bot 的 messages 会涨到 263 条 / 1.3MB：
它没有结构可查，只能靠读历史来重建「现在到哪一步了」。

## 5. 缺口四：标题被截成 24 字，而它同时是「给人看的名字」和「给模型看的需求」

两处截断：

- 旧入口 `apps/diy2/server/app.ts:2442`：`speech.slice(0, 24)`
- bot 工具 `pkgs.ts/agent/entity-runtime/src/tools/start-workflow.ts:69`：`title: z.string().min(1).max(20)`

**实测**：10 条 run 里 **6 条** `length(title) === 24`，全是断句。最典型的一条：

```
fl-01a24a6c  「无法识别的错误就不要重试了，直接停下报错，但提供」
```

后半句（重试按钮 + UI 显性化）没了。而 `promptOf` 的第一行就是

```
你是工作流「${run.title}」的「${stage.name}」阶段。
```

⇒ 每个阶段 bot 读到的需求名都是这个断句。**这不是排版问题**：同一个字段承担了两个用途（列表里认人的短名 / 提示词里的需求陈述），
为了前者好看牺牲了后者完整。

## 6. 缺口五：`submit_step_result` 只交「判词」，不交「产物」

`tools/step-result.ts:56-68` 的入参是 `verdict / reason / acceptance[{id, done, note}]`。
没有「我改了哪些文件 / 产物在哪 / 供下一步读取的地址」。
所以即便把 §4 的「前序产出进提示词」做了，能传的也只有一句话判词 —— 真正的交付物仍要靠下一步自己去找。

## 7. 建议（按可执行性排序，含冲突面）

| # | 做什么 | 改哪 | 代价 / 风险 |
|---|---|---|---|
| A | 给 room 上下文加 **`flow` 节**：`{ runId, title, status, stage: {id, name, index, total}, round, acceptance: {total, done}, lastReject?: {stage, reason} }` | `system-context.ts:367`（新 provider）+ 宿主把 `room.data` 或 run 快照喂进来 | 低。数据全都已算好（`flowRoomData`），只是没人投。**不碰** `room-log.ts` / `room.ts` / `session.ts`，与在飞的 #771（46 房 envelope）不撞 |
| B | `promptOf` 带**前序阶段结论 + 打回原因 + 阶段序号** | `apps/diy2/server/flow.ts:978` | 中。与 46/68 房在改的 `flow.ts` 冲突面最大，建议等它们落地后单独一刀 |
| C | 验收项为空时**不留白**：明确写「本 run 没有验收项，结论里自己写清判据」 | `flow.ts:983` | 极低。一行分支 |
| D | 短标题与需求陈述分离：`title` 只给人看，全句另存字段并进提示词 | `app.ts:2442` / `tools/start-workflow.ts:69` / `flow.ts:978` | 中。要迁存量（6 条断句标题无法还原，只能不再产生新的） |
| E | `submit_step_result` 加 `artifacts: string[]`（改了哪些文件 / 产物地址） | `tools/step-result.ts` + `flow.ts:1560` | 低，但要定「谁来读它」才有意义（依赖 B） |

一句话取舍：**先做 A 和 C**（都是「把已有的东西投出来 / 别留白」，几乎不增加新概念，也不与在飞的 PR 抢文件），
B / D / E 属于「改 flow 自己」，建议排在 46/68 房那批 flow 改动之后，免得三处同时改 `flow.ts`。

## 8. 复现（每条结论对应的命令）

```bash
# ① 阶段 bot 的 system 构成（三个 chunk、39KB、零 flow 信息）
#    run_code: await api.chat.requests({ id: 'fl-01a25396-room', limit: 3 })
# ② 标题截断：10 条里 6 条正好 24 字
sqlite3 ~/.diy2/diy2.db "select id,title,length(title) from flow_runs where length(title)=24;"
# ③ 验收项缺席：10 条里 6 条为空
sqlite3 ~/.diy2/diy2.db "select case when length(acceptance)<=2 then 'empty' else 'has' end k, count(*) from flow_runs group by k;"
# ④ 打回原因只走 saySystem（scope:'ui'，但 toMessage 不看 scope）
rg -n "打回" apps/diy2/server/flow.ts | sed -n '1,12p'
```
