# room 词汇重定位（2026-12-12 · u267）

> 状态：候选。方案已定形（三步三个 PR），等开工；计数是 2026-12-12 实盘。
> 账本：#267。相关的：#261（盘点）、#265（`RoomActor` → `BotActor`，已完成 PR #926）、#266（`apps/diy2` 拆分）。

<!-- numbers-ok: 2026-12-12 `rg` 主链（pkgs.ts + apps/diy2，排除 dist 与旧 apps/diy-app）实盘 -->
## 0. 一句话

一房一 bot 之后，「房间」已经不参与运算，只剩**地址**这一个用途。所以：**词要么换成它指的是什么，要么删掉**；
只有「多个 bot 在一个对话里」这种真 room（会议 / 群聊）才配叫 room —— 那部分单独一个 `room` 包，主链不混。

判据（改完可机器验）：`rg -i 'room'` 在主链只剩三处白名单 —— ① 迁移文件里的历史列名 ② `room` 包自己 ③ 文档。

## 1. 现在这些词各指什么

| 词 | 出现 | 现在实际指什么 | 判断 |
|---|---|---|---|
| `roomId` / `room_id` | 1372 / 库 2 列 | **地址**：这条会话属于哪个 task / project / flow-run / 全局 bot | 不是房间，是「会话的 id」 |
| `Room`（类型） | 258 | 一个对话容器：id + type + 元数据 + 成员（一房一 bot ⇒ 成员恒 1） | 容器还在，但它是**会话** |
| `RoomRow` / `RoomView` / `RoomLike` | 38 / 11 / 19 | 侧栏行、协议行、只要 id/type/members 的最小形状 | 同上 |
| `RoomMember` | 23 | 成员（今天恒为一个 bot） | 概念可删，读端只要 `botId` |
| `RoomLog` / `RoomEntry` | 14 / 31 | 会话日志（条目流）与其渲染形状 | 是**会话**，不是房间 |
| `RoomEvent` | 15 | 房间事件（`AgentEvent` 的旧名） | 与 `AgentEvent` 重复 |
| `RoomStatusBar` / `RoomStatusChips` / `RoomStatusKind` | 15 / 9 / 8 | 状态栏 / 状态胶囊 / 状态类别 | 是**会话/席位状态**，不是房间状态 |
| `RoomDialogsProvider` | 20 | UI 弹窗 provider（命名沿用了旧词） | 与 room 无关，纯误用 |
| `ROOM_SCENARIOS` / `replayRoom` | 12 | 测试剧本与回放夹具 | 与 room 无关，纯命名 |
| `rooms.*`（RPC） | 3 个方法 | `list`（侧栏要什么一次拿全）/ `post`（以某 bot 身份发）/ `markRead` | 是**会话**的三个动作 |

库列只剩两处：`flow_runs.room_id`（**u247 之后它就等于 `flow_runs.id`**）、`journal.room_id`。
`deliveries` / `turns` / `entity_items` 早就是 `entity_id` / `bot_id` 了。

## 2. 目标词表

| 现在 | 改成 | 理由 |
|---|---|---|
| `roomId` / `room_id` | `conversationId` / `conversation_id` | 它选中的是「一段会话」。`threadId` 也行，但「会话」在全仓已有词（`bot_session_state` / `SessionJournal`），不新造 |
| `Room` | `Conversation` | 容器 = 一段会话 + 它的元数据（title / status / owner） |
| `RoomRow` / `RoomView` / `RoomLike` | `ConversationRow` / `ConversationView` / `ConversationLike` | 同上 |
| `RoomMember` | **删**（读端要 `botId` 就够） | 一房一 bot 之后「成员表」只剩一个元素，留个类型就是留一份可能漂移的真相 |
| `RoomLog` / `RoomEntry` | `ConversationLog` / `ConversationEntry` | 条目流是会话的，不是房间的 |
| `RoomEvent` | **删**（统一用 `AgentEvent`） | 两个名字一个东西 |
| `RoomStatusBar` / `RoomStatusChips` / `RoomStatusKind` | `ConversationStatusBar` / … | 状态是会话 / 席位的 |
| `RoomDialogsProvider` | `DialogsProvider`（或按用途命名） | **纯误用**，与 room 无关 |
| `ROOM_SCENARIOS` / `replayRoom` | `CONVERSATION_SCENARIOS` / `replayConversation` | 纯命名 |
| `rooms.list/post/markRead` | `conversations.list/post/markRead` | 三个动作都是对「会话」做的 |
| `flow_runs.room_id` | **删列**（= `flow_runs.id`） | u247 之后两列恒等，留着就是第二份真相 |
| `journal.room_id` | `journal.conversation_id` | 同上 |
| 文件 `room.ts` / `room-log.ts` / `room-scenarios.ts` / `sample-rooms.ts` / `post-room` 工具 | `conversation*.ts` / `post-message` | 文件名叫 room 会让人以为里面有房间逻辑 |

## 3. 什么才配叫 room（→ 未来的 `room` 包）

**判据：只有「同一个对话里多个 bot」才需要 room 这个词。** 今天符合的只有讨论稿里的东西：

| 能力 | 现状 | 出处 |
|---|---|---|
| 会议（多个 bot 轮流发言、有人主持） | **零代码**，只有领域模型讨论 | `docs/plans/2026-11-27-bot-domain-model.md` |
| 群聊（人 + 多 bot 同场） | 2026-11-27 起明确不做（一房一 bot） | 同上 / `2026-11-27-room-boundary.md` |

所以 **现在不建 `room` 包**：没有代码要搬，建出来就是空壳（与「不留死表」同一条原则）。
等会议真的要开工时，新建 `pkgs.ts/agent/room`，把「多 bot 编排」放进去，**主链只依赖它的接口**。

## 4. 落地顺序（每步行为不变、测试不变）

1. **协议层改名（不动库）**：`protocol/room.ts` → `conversation.ts`，`Room` / `RoomRow` / `RoomView` / `RoomLike` / `RoomLog` / `RoomEntry` / `RoomEvent` / `rooms.*` 按上表改；`RoomMember` 先留一处兼容再逐步删。
   验收：`rg '\bRoom[A-Z]'` 只剩 `Conversation*`；`vitest` 全绿；UI 不动（类型名变了，值没变）。
2. **库列改名（带迁移）**：`journal.room_id` → `conversation_id`；`flow_runs.room_id` 直接删（= id）。
   验收：生产副本跑完迁移后，`journal` 行数不变、`flow_runs` 一行不少；`rg 'room_id'` 只剩迁移文件。
3. **文件 / 工具 / RPC 名**：文件名、`post-room` 工具名（→ `post-message`）、RPC 域名。
   验收：`rg -i room` 主链只剩白名单。

**每一步单独一个 PR**：57 个标识符名 + 1372 处字段引用，一次改完没法 review，也没法 bisect。

## 5. 与其它账本的关系

- u261：盘点（本文就是它的结论）
- u265：`RoomActor` → `BotActor`（已完成，PR #926）—— 那一步先做，是因为「actor 管的是 bot 的会话」这件事最容易误会
- u266：`apps/diy2` 拆分（`app.ts` 3477 行）—— 与本文正交，但那步会顺带把大量 `rooms.*` 的装配代码搬走，顺序上建议**先本文的第 1 步**（改名后再搬，搬过去的代码不用再改一遍）
