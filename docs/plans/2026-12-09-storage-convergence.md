# 存储收敛：从九张表到「一份事件流 + 派生表」

> 状态：草稿（迁移路线，待用户拍第一步是否开工）
>
> 承接：`docs/demo/2026-12-09-dsh-simplified.html`（目标态）、
> `docs/plans/2026-12-09-agui-review.md`（AG-UI 佐证）。
> 本文只回答一件事：**怎么从现状走到目标态，每步能单独上线**。

---

## 0. 目标模型（一张表 + 若干派生表）

```
events(entity_id, seq, type, time, data)     ← 唯一真源，append-only
  ├─ 房间公共层：user/message · conclusion · notice
  ├─ bot 私有层：assistant/message（含 reasoning）· tool/call · tool/result · step/start · step/end
  └─ 系统层：job/registered · job/settled · ask/asked · ask/answered · turn/start · turn/end

派生表（都可丢弃重建）
  ├─ llm_calls        ← assistant/message（turn, step, provider, model, tokens…）
  ├─ tool_calls       ← tool/call
  └─ turn_settlements ← turn/end（用量、金额、reason）

固定大小投影（每 session 一份，O(1)）
  └─ latestTurn: 'none' | 'open' | 'interrupted' | 'ended'
```

**判据（唯一一条）**：这张表丢了能不能从 `events` 完整重建？
- 能 → 必须建（派生表 / 投影）
- 不能 → 不许建（说明业务数据住在事件流之外，那是「两份对齐」的源头）

---

## 1. 现状：九张表，多数是重复的

> 下面行数全部来自 **2026-12-09 对生产库 `~/.diy2/diy2.db` 的 `COUNT(*)`**（一次性盘点，
> 不是活的指标；要看当前值请直接查库）。

| 表 | 行数 | 是什么 | 判定 |
|---|---|---|---|
| `entity_items` | **81523** | 房间事件流（chat 15020 / tool 65200 / notice 785 / error 291） | ✅ **就是 events 的雏形** |
| `room_entries` | 5297 | 房间公共条目（say 3207 / conclusion 2090） | ❌ **100% 可从 entity_items 重建**（见 §2） |
| `deliveries` | 3029 | 投递状态机 | ❌ 进事件流就没这个概念 |
| `asks` | 429 | 提问与回答 | ❌ 改成 `ask/asked` + `ask/answered` 事件 |
| `turn_settlements` | 1209 | 每轮用量与金额 | ✅ 派生表（`llm_calls` 同构） |
| `turn_open` | 1 | 哪个轮没结束 | ✅ 缩成 `latestTurn` 投影 |
| `rooms_v0` | 24 | 容器（19 task + 5 project） | ✅ 保留（是身份，不是事件） |
| `room_members` | 87 | 成员（每房 avg 1.0） | ❌ 房间一 bot，等于外键 |
| `bots` | 79 | 身份 | ✅ 保留（扶正成父类） |
| `bot_profiles` | 15 | 出生模板（8 行已死） | ❌ 删（color/instructions 用户已定删） |

### 会话文件

- 65 个 `.jsonl`，共 **454MB**，最大单个 **147MB**（`bot-01a2227a`，挂 9 个房）<!-- numbers-ok: 一次性盘点，2026-12-09 `du -sh ~/.diy2/sessions` / `ls -l` -->
- 内容：`checkpoint` / `append` / `request` / `usage` / `compact` / `step` / `turn.start`
- ⚠️ `reasoning` **只在这里**，DB 一条都没有（实测某会话 34/121 = 28%）

---

## 2. 关键实测：`room_entries` 一半可重建，`conclusion` 不能

> ⚠️ **本文 v1（#798）曾写「纯副本、零例外」，那是错的**，已按重新核对的数字改写。
> 当时的错误方法：`conclusion` 按 `turnId` 关联 `entity_items` 的 `chat` 项，查得 0 个对不上。
> 那是**巧合匹配** —— 同一轮里恰好有别的 chat 项（比如人之后又说了句）。关联键命中只是必要条件。

按内容重新核对（2026-12-09 对生产库）：

| 类型 | 条数 | 能否从 `entity_items` 重建 | 判据 |
|---|---|---|---|
| `say`（带 messageId） | 2561 | ✅ **100%**（2561/2561） | `messageId` = `entity_items.id` |
| `say`（老数据无 messageId） | 662 | ✅ 全部可对上 | `text` + `at`（±5s） |
| `conclusion` | 2097 | ❌ **不是副本** | 见下 |

### `conclusion` 到底是什么

它**不是独立数据**，而是「同一轮各段 assistant 文本按 id 顺序拼接」：

```
某轮 conclusion 21679 字符
  = msg-mwip6a23 (5964) + #1 (28) + #6 (3225) + #8 (11457) + #9 (1005)
  = 21679  ✓ 完全对上
```

但**不能靠这个重建**：

- **856 条** conclusion 在 `entity_items` 里连一个 `msg-*` 段都没有（全是 2026-11-28 之前的老数据）
- 2026-11-28 之后的 986 条里，**959 条拼接完全相等（97.3%）**，27 条不等 ——
  原因是**续写轮 / 中途插话**把 assistant 文本切成了多段，拼出来与最终发布的那版不同

**结论（修正后）**：
- `say` 可以完全从 `entity_items` 重建 → 这部分能降级
- `conclusion` **不行** → 第 ① 步必须先把 conclusion 写成一条 item，否则删表就丢数据

注意 `entity_items.seq` 是**全局自增**，而 `room_entries.seq` 是**房间内自增**——
迁移时要按 `entity_id` 分组重编 seq（或直接用 `entity_items` 的 `(entity_id, seq)`）。

---

## 3. 分四步走（每步能单独上线）

### 第 1 步：让 `conclusion` 也写一条 item（**先决条件**）

§2 查清了：`say` 能 100% 重建，但 `conclusion` 不能（856 条连 `msg-*` 段都没有）。
所以降级之前必须先把它补进 `entity_items`。

**改什么**
- `publishConclusion()`（`room.ts:2083`）在 `appendEntry()` 之后补一次 `appendItem()`：
  ```ts
  const item: Item = { id: `c-${turnId}-${bot.id}`, seq: store.seqOf(id)+1, ..., 
                       type: 'chat', author: bot, scope: 'room', data: { text: result.text } };
  store.appendItem(this.id, item);
  ```
- 存量 2097 条 conclusion 做一次回填（一次性迁移）：`INSERT` 成对应 item，
  id 用 `c-<turnId>-<botId>` 避免与既有 id 冲突

**中间态是否自洽**：是。写一条 item 不改任何读路径 —— 只是多了数据。

**风险**：UI 现在读 items，突然多出 2097 条「chat」会**重复显示**（同一条结论既在流式段里、
又是新的一条）。所以这条 item 要带一个标记（如 `source.kind: 'conclusion'`），
UI 侧过滤掉 —— 或者干脆等第 ④ 步一起做。

---

### 第 1b 步：`room_entries` 降级成派生视图 —— ⚠️ 实测风险比预想大，需要单独设计

> **2026-12-11 已落地（u240）—— 结论：做成了「读时派生」，`room_entries` 退役。**
> <!-- numbers-ok: 2026-12-11 对生产副本 /tmp/v5.db（跑真实 openStore）的一次性对账；数字是那一次的结果 -->
> 三个障碍的实际解法与实测数字：
>
> - **障碍 1（早期 item 没进过日志）**：生产副本上只剩 **55 条**（`proj:diy` 52 + 三个调试房各 1，
>   全是 2026-11-13~14）—— 迁移 `084-entry-not-logged` 把它们记成 `scope:'trace'`（只留档、不进日志），
>   派生判据是 `u-*` 且 `scope !== 'trace'`。**不补历史**（补了这 4 个房的 seq 会整体后移、打断水位）。
> - **障碍 3（seq 重编号）**：派生顺序改用「**出现顺序**」而不是 `item.seq` 或 `at` ——
>   规则抽到协议层 `orderedByAppearance`（`order` 优先，缺 `order` 的按 `at` 在梯子里插值），
>   UI 时间线与后端派生共用同一把尺子。`say()` / `publishConclusion()` 现在把**同一个时刻**传给
>   条目与 item（以前各调一次 `now()`，4178 条差 1~12ms）。
> - **障碍 2（水位）**：对账后 85 个房里 **83 个逐条相等**（内容 0 差异），只有 `proj:diy`（171 条）
>   与 `task:t-001`（68 条）顺序不同 —— 那两个房的 `room_entries` 当年是回填/重排写进去的，
>   item 侧复现不了。**取舍**：接受这两处位移（最大 ±2），不为此改 item 的 `order`
>   （改了就破坏它们在 UI 时间线里与工具条目的相对位置）。
> - **写读两侧**：`store.roomEntries()` 改成 `entriesFromItems(itemsOf(room))`；
>   `appendEntry()` 不再落表（只维护内存那份）；迁移 `085-entries-derived` 把老表改名
>   `room_entries_v0` **留档**（不删，对账脚本靠它）；自检里依赖该表的三条挂了 `table` 守卫、自动跳过。
   > **2026-12-12 更新**：留档表已于迁移 096（`drop-room-entries-v0`）删除 —— 对账早已做完、派生公式被测试钉着、它零读端，却白占 11.3 MB。见那条迁移的头注释。
>
> 生产副本实测（`/tmp/v5.db`，跑真实 `openStore`）：迁移只跑 2 条、留档 6456 条；
> 82 个有历史的房逐房比对——内容 0 差异、顺序 2 个房不同（就是上面那两个）；
> 新写一条 item 后日志立刻多一条（`roomEntries()` 1 → 2），不再写第二张表。


**前提**：第 1 步已上线且回填完成（✅ #801 / #802 / #803）。

**原本想做**：`store.roomEntries(id)` 改成「`itemsOf(id)` 过滤出 say/conclusion 并重编 seq」。

**2026-12-09 实测后发现的三个障碍**

1. **717 条 item 从来没有进过 `room_entries`**（2026-11-17 ~ 11-23 的早期数据，25 个房间，包括 `proj:diy` 的 134 条）。<!-- numbers-ok: 2026-12-09 对 ~/.diy2/diy2.db 的一次性查询（entity_items 里 id like 'u-%' 且无对应 room_entries 的 messageId） -->
   派生会把它们**插到时间线最前面** ⇒ 该房间所有 seq 整体后移 134。
2. **seq 后移会打断水位**。`room.ts` 回放用 `from = saved.logSeqs[roomId]`，
   `hasInContext(room, seq)` 也是按 `(房间, seq)` 精确比对 —— seq 一变，
   已有 transcript 里的旧 seq 就全对不上 ⇒ **重复进上下文**。
   实测 `sessions/bot-proj_diy.jsonl` 的 checkpoint 里 `logSeqs = None`（老格式，走 `logSeqs['']` 兜底），
   这个数就是那条被打破的水位。
3. **`room_entries` 的 seq 是房间内自增，`entity_items.seq` 是全局自增** —— 派生要先按 `at` 重排再编号，
   而「重排后的编号」与存量编号只在「没有那 717 条」时才相等（已验：现有 5290 条里
   `at` 严格随 seq 递增，0 倒退 0 并列）。

**所以 1b 不是「换个实现」那么简单，它要么先解决 seq 重编号，要么承认 `room_entries` 是长期存在的派生表。**

### 建议的替代做法（更接近 dsh 的模型，风险也小）

dsh 的派生表**本来就允许存在**（`derive.ts` 原话：「a derived table can be dropped and
refilled at any time」）。所以「降级」的正确含义不是「让读端每次现算」，而是：

- **`room_entries` 保留**，但明确规定它是**可丢弃、可从 items 重建的派生表**
- 新增 `rebuildRoomEntries(roomId)`：按 `at` 重排 → 重编 seq → 覆盖写
- 新增一致性自检（`verify-migrations` 或启动自检）：`room_entries` 与「从 items 派生」的差异为 0
- 那样「写两份会不会漂」这个问题就变成**可检测的**，而不是靠约定

**要拍板的点**：那 717 条早期 item 要不要补进 `room_entries`
（补 = 老房间的 bot 会看到 11 月中旬那批人话；不补 = 派生规则要显式排除「没有对应 entry 的早期 item」）。

---

### 第 2 步：`deliveries` 与 `asks` 并入事件流

**deliveries（3029 行）**
- 现状：每条消息 × 每个收件人一行，维护 `pending → working → delivered` 状态机
- 改成：投递不再落表；消息进 `events` 就算送达。要「投递中」这个 UI 状态，
  从 `latestTurn === 'open'` 推导
- 崩溃恢复：`pendingDeliveries()` 改成「扫 events 找没有对应响应的 `user/message`」

**asks（429 行）**
- 现状：`putAsk` / `asksOf` / `pruneAsks` 一张表
- 改成两个事件：`ask/asked{askId, request}` + `ask/answered{askId, answer}` 或 `ask/cancelled{askId, reason}`
- 当前待答状态 = 投影（固定大小：pending 的 askId 集合）

**中间态**：可先「双写」（既写表又写事件），比照读完一致后再删表。
这是三处里唯一需要双写的，因为 asks 有「pending 必须落库」的硬要求。

---

### 第 3 步：`bot_profiles` 删除，`bots` 扶正

**改什么**
- `bots` 表加 `instructions` / `color`（按领域类型给常量默认，不再可配）
- 迁移：每个 bot 行的 `profile_id` → 把 profile 的 `model_key` 落到 bot 行（已有该列）
- 删 `bot_profiles`（15 行）与 `bot_profile_defaults`
- `bot-identities.ts::botIdentitiesOf` 简化成「读 bots + 派生名字」

**为什么能单独上线**：`derivedName` 早就从任务/项目名派生（2026-12-02 定的），
profile 只剩 color / instructions / model_key 三样。用户已定删前两样。

**风险**：设置页「机器人」那一段会消失。需要同时给出替代（按领域类型的默认模型）。

---

### 第 4 步：session 按房间分文件 + 事件流合一

**这是最大的一步，也是唯一碰「数据搬家」的一步。**

- 文件键：`sessions/<bot>.jsonl` → `sessions/<room>__<bot>.jsonl`（用户已裁 u192 = A）
- **不复制旧文件**（147MB × 9 房 = 1.3GB）：旧文件原样留存并改名 `.pre-split`，
  新文件从「按房间重建」生成
- 重建源：`room_entries`（= 该房公共层）+ `entity_items`（= 工具调用与结果）
- ⚠️ **reasoning 会丢**（34/121 = 28%），这是明知的代价，记在文档里

**中间态**：新文件建好前，旧文件仍是唯一真源 → 需要一个「双读」窗口期。

---

## 4. 每步的收益与代价

| 步 | 收益 | 代价 | 能单独上线 |
|---|---|---|---|
| 1 | 写入口从 2 个变 1 个；`room_entries` 不再会与 items 不一致 | 读路径多一层过滤（可缓存） | ✅ |
| 2 | 删掉 3458 行状态机；「投递中」这个中间态消失 | asks 需要双写窗口；崩溃恢复改成扫事件 | ✅ |
| 3 | 身份模型干净（一个领域一个 bot，父类只有 model） | 设置页机器人段消失，需替代 | ✅ |
| 4 | 覆盖与 seq 撞号从根上消失；跨房间不再串味 | **reasoning 丢失 28%**；UI 读路径要改 | ✅（但最大） |

---

## 5. 不建议做的事

1. **不要一步删表** —— 数据、服务端、UI 三层同时动，出事无法定位
2. **不要用继承表（class table inheritance）代替派生表** —— 子表一旦是数据唯一居所，
   事件流就不再是真源，等于把「两份对齐」换个地方重演
3. **不要给 turn/step 建实体表** —— 只需要 `latestTurn` 一个枚举（O(1)），
   历史轮次从事件流扫；建表就要 UPDATE，与 append-only 冲突
4. **不要把 `reasoning` 丢掉再从 DB 重建** —— DB 里根本没有，重建不出来

---

## 6. 待用户拍的三件事

1. **从第几步开始**（建议 1 → 2 → 3 → 4，但可以先只做 1 验证）
2. **设置页「机器人」那段怎么替代**（按领域类型给默认 / 只留默认模型 / 整段删）
3. **第 4 步的旧会话文件留多久**（永久归档 / 30 天后删 / 用户手动清）
