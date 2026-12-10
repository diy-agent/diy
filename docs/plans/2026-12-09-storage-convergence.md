# 存储收敛：从九张表到「一份事件流 + 派生表」

> 状态：草稿（迁移路线）。第 ① 步已落地（`room_entries` 降级那半仍待拍）；第 ② 步里的 asks 已完成
> （`asks` 表已退役），deliveries 走到 ③/④ 之间 —— 见 §3 第 2 步的对账结果。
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

**deliveries（生产 3258 行）** —— ⚠️ 本文原设想的「投递不再落表」**被实测否掉**（2026-12-10）

- 原设想：投递不再落表；消息进 `events` 就算送达。要「投递中」这个 UI 状态，从 `latestTurn === 'open'` 推导
- **为什么不行**：`item.target.members` 记的是**产生那一刻的接收意图**（还带 quiet / 无人接收的 reason），
  不是「实际投给了谁、到没到」—— 实测 3255 行投递里只有 **1037 行**的 `bot_id` 出现在同房那条消息的
  `target` 里（而且 `target` 只在 954 条消息上有）。<!-- numbers-ok: 同上，一次性实测 -->`deliveries` 另有三样 target 里没有的事实：
  `mode`（human / system）、`turn` / `turn_id`（**被哪一轮收下**）、`text`（原文快照）
- 实际做法（与 asks 同一套路，四步，前两步已进 main #830 `35fcc3ea`）：
  1. **双写**：`setDelivery` 是状态转换的唯一入口，在那里记一条
     `delivery.queued|working|delivered|failed|cancelled`，只在状态**真的变了**时记
  2. **存量回填**（迁移 `072-deliveries-into-events`）：生产副本 3256 行 → 3253 条事件
     （3 行实体已删跳过），幂等判据 = 任一 `delivery.*` 事件存在即跳过
  3. **派生对账**：`deliveryRecordsOf()`（读表）与 `derivedDeliveryRecordsOf()`（折事件）逐字段比
  4. **切读端 + `DROP TABLE deliveries`**

**第 ③ 步的对账结果（2026-12-10，真实生产库副本）**

<!-- numbers-ok: 一次性实测结果 —— 2026-12-10T10:03 对生产 `~/.diy2/diy2.db` 的 `.backup` 副本跑对账脚本所得，副本过后即丢，数字不会再更新 -->
| 项 | 数 |
|---|---|
| 涉及房间 | 77 |
| 表行 | 3258 |
| 派生行 | 3255 |
| 逐条逐字段比过 | 3255 |
| 字段不符 | 4（全是 `text`） |
| 仅派生有（表已删） | 0 |
| 仅表有（事件缺） | 3 |

两类差异都已查清，**都不是折叠规则错**：

- 那 4 行：表里 `text` 已被 `pruneDeliveries` 清掉（正文保留期 7 天），而事件流是 append-only 所以原文还在。除 `text` 外六项全等
- 那 3 行：`fl-01a25454-room` / `proj:dbg5-mwecurii` / `proj:dbg6-mwed9nkn` 三个房间的实体已不存在 →
  回填时 `events.subject` 外键写不进去（就是迁移日志里那「3 行跳过」）

**第 ④ 步开工前必须先定的一件事**：保留期（正文 7 天 / 整行 30 天，`app.ts` 的 `pruneDeliveries`）
现在靠**删数据**实现，而事件流不删。两条路：

- (a) **读时截断**（asks 就是这样：保留期到了就不显示，数据不删）
- (b) 把 prune 动作也记成事件（`delivery.text-cleared` / `delivery.dropped`）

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
