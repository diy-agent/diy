# asks 并入事件流：记划（u233）

> 状态：草稿
>
> 存储收敛的第 ② 步里**唯一需要双写**的那一半。做它的理由不是「表多了」，
> 而是它违反了那条判据：**这张表丢了，能不能从事件流重建？**
> `deliveries`（3029 行）能丢、`turn_settlements`（1209 行）能丢，
> 而**提问的生命周期只住在 `asks` 里** —— 谁问的、问什么、答没答、为什么作废，删了就没了。

## 一、现状（生产库实测）

```
asks 448 行：answered 249 / expired 106 / cancelled 92 / pending 1
表结构：ask_id / entity_id / at / request(json) / state / answer(json) / reason / settled_at
```

**读写点只有三处**（这决定了改动面比想象中小）：

| 位置 | 做什么 |
|---|---|
| `db.ts::putAsk` | 唯一写入口：insert 或 update（state / answer / reason / settled_at） |
| `db.ts::asksOf` | 读：`WHERE entity_id = ? ORDER BY at`，全量返回 |
| `db.ts::pruneAsks` | 清：非 pending 的只留最近 50 条 |
| `room.ts:341` | 构造 AskGate 时从库恢复 |
| `room.ts:1059` / `:1069` | 提问 / 回答落库 + 顺手 prune |

也就是说：**没有别的代码直接碰这张表**。UI 拿的是 `chat.history` 里带出来的 `asks` / `answered`。

## 二、目标形态

两个（其实是三个）事件，落在既有的 `events` 表上：

```
ask/asked      { askId, request, turnId?, owner?, toolCallId? }
ask/answered   { askId, answer }
ask/cancelled  { askId, reason }       # 人放弃 / 被新提问顶掉 / 房间关了
```

**「当前待答」= 投影**：`asked` 减去 `answered|cancelled` 剩下的那些。
按 dsh 的说法这是「固定大小的投影」—— 一个房间同时最多 1 条 pending（每成员一张未结），
所以这份投影是 O(成员数)，不是 O(历史)。

**为什么用 `events` 表而不是 `entity_items`**：提问是**房间级事实**，不是时间线上的消息
（时间线上的那张卡片是由它派生出来的 UI，`buildTimeline` 已经这么做了）。
`events` 本来就是「subject + event + data」的通用流，`journal` 已经住在里面。

## 三、四步走（每步独立可上）

### 第 1 步：加事件 + 双写（不动任何读端）

- `putAsk` 里除了写表，再写一条事件。**只加写，不改读。**
- 三种状态转换各写一条：新建 → `ask/asked`；answered/expired/cancelled → 对应的那条。
- 中间态自洽：表还是唯一真源，事件是「顺手留的档」。

**验证**：跑一轮提问 → 回答，`events` 里出现 `ask/asked` + `ask/answered`，两边的
askId / answer 逐字一致；`asks` 表内容不变。

### 第 2 步：存量回填（一次性迁移）

把 448 行回填成事件。顺序必须是 `asked` 在前、`answered|cancelled` 在后
（同一 askId 的两条事件按 `at` 排）。

**幂等判据**：`events` 里已经有这个 askId 的 `ask/asked`。

**验证**：回填后「从事件派生出的状态」与 `asks` 表**逐行一致**（448 行全对，不是抽样）。

### 第 3 步：读端改从事件派生（双读对账）

`asksOf` 改成从事件流派生；**同时**在测试里对账：派生结果 === 表里的结果。
这一步先不改生产的读路径，只在测试 / 自检里跑。

**验证**：真实库副本上 448 行的派生结果与表**逐字相等**；不等就停下来查，别硬切。

### 第 4 步：切读端 + 删表

- `asksOf` 只读事件；`putAsk` 只写事件。
- `pruneAsks` 变成「事件流不需要删」（append-only，本来就不该 prune —— 这是额外收益）。
- 迁移里 `DROP TABLE asks`。

## 四、风险与取舍

| 风险 | 判断 |
|---|---|
| **pending 必须落库**（掉电后要能恢复） | 双写期间两份都写；切完之后事件流就是库，天然满足 |
| 提问卡片在界面上的位置 | 不受影响：UI 一直是从 `asks` 字段读，那字段由服务端给 |
| 历史 cards 的「已回答」列表 | 派生规则要覆盖 expired / cancelled 两种终态，否则会当成 pending 一直挂着 |
| `pruneAsks` 的语义消失 | 是**好事**：现在会删掉超过 50 条的历史问答，删了就不可恢复 |

## 五、不做什么

- **不把提问搬进 `entity_items`** —— 它是房间级事实，不是时间线消息；混进去会让
  `buildTimeline` 多一条「这类 item 不画」的特例，正是我们要消掉的那种特例。
- **不动 `deliveries`** —— 那一半（投递状态机）是独立的另一件事，混在一起就分不清
  哪个改动导致的问题。

## 六、先做哪一步

从**第 1 步**开始：只加写、不改读，任何一步出错都能靠「删掉事件」回到今天的状态。
