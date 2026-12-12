# room 词汇重定位 v2（bot 口径）· 2026-12-13

> 状态：**定稿**（2026-12-13 用户拍板两条命名；其余按 2026-12-12「Bot 是领域父类型」的口径推得）。
> 账本：`#267`。作废的前稿：`docs/plans/2026-12-12-room-vocabulary.md`（conversation 口径，已被推翻）。

## 0. 一句话

一房一 bot 之后，「房间」不再参与运算。库列已经改成 `bot_id`（迁移 100 / PR #933）——
现在把**协议类型名、字段名、RPC 域名、文件名**跟着改，判据是：

> `rg -i '\broom'` 在主链只剩白名单：迁移文件里的历史列名、文档、`apps/diy-app`（已归档）。

## 1. 映射表（定稿）

| 现在 | 改成 | 依据 |
|---|---|---|
| `roomId` / `room_id`（字段/参数，主链 **1074 处 / 114 文件**） | `botId` / `bot_id` | 会话 id **就是** bot id（u247）；库列已经是 `bot_id` |
| `Room`（接口，types.ts:56） | `Chat` | 「一段对话」—— `Room → Bot` **撞名**（`Bot` 接口已存在，types.ts:137，语义是「实体」不是「对话视图」）；`Chat` 与 `chat.*` RPC、`ChatStatus` 同族。真正的「Bot 吸收对话属性」是 `#269` 的事 |
| `RoomLike` / `RoomView` / `RoomRow` | `ChatLike` / `ChatView` / `ChatRow` | 同上 |
| `RoomMember`（23 处） | **删** | 一房一 bot 之后成员恒为一个，读端只要 `botId` |
| `RoomEvent`（15 处） | **删**，统一用 `AgentEvent` | 一个东西两个名字 |
| `RoomEntry`（31 处） | `TimelineEntry` | **用户 2026-12-13 拍板**：时间线条目（`entity_items` 的一行） |
| `RoomLog`（14 处，class） | `TimelineLog` | 与 `TimelineEntry` 同族。**用户拍的是 `SessionLog`，但那个名字已被占用**（`session-journal.ts` 的 `SessionLog` = 一个 bot 的会话上下文日志），同包内不能同义两用 |
| `RoomStatus` / `RoomStatusKind` / `RoomStatusCounts` | `ChatStatus` / `ChatStatusKind` / `ChatStatusCounts` | 它是「这段对话能不能收投递」，与 `chat.*` 域同族 |
| `RoomStatusBar` / `RoomStatusChips` | `ChatStatusBar` / `ChatStatusChips` | 同上 |
| `RoomDialogsProvider`（20 处） | `DialogsProvider` | **纯误用**，与房间无关 |
| `rooms.list` / `rooms.post` / `rooms.markRead`（79 处调用） | `chat.list` / `chat.post` / `chat.markRead` | **用户 2026-12-13 拍板** |
| 文件 `room.ts`（protocol）/ `room-log.ts` | `chat.ts` / `timeline-log.ts` | 文件名跟着类型走 |

## 2. 分批（每批一个 PR，行为不变、测试不变）

1. **协议类型名（不动库、不动行为）**：`protocol/src/room.ts` → `chat.ts`；`types.ts` 里的 `Room*` 按上表改；`RoomMember` / `RoomEvent` 的删要连带清读端。验收：`rg '\bRoom[A-Z]'` 只剩 `RoomDialogsProvider`（下一批）。
2. **RPC 域名 `rooms.*` → `chat.*`**（79 处调用，服务端与 UI 一起改；协议版本号 +1）。
3. **`roomId` → `botId`**（1074 处；机械但跨包，**先 `rg -l` 出同名兄弟文件再按包界定范围** —— 2026-12-12 踩过 `./session.js` 跨包误改的坑）。
4. **文件名与测试夹具**：`RoomRow.tsx` / `room-scenarios.ts` / `sample-rooms.ts`，`ROOM_SCENARIOS` → `CHAT_SCENARIOS`。

## 3. 不做

- `apps/diy-app/**` 里的 room（已归档、不在 workspaces、不构建）
- 迁移文件里的历史列名（`room_id` 出现在 100 之前的迁移里，是历史事实）
- 真为「多 bot 群聊」预留的能力（会议）：**现在零代码**，等开工再建 `room` 包（与「不留死表」同一条原则）
