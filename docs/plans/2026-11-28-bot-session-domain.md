# bot / session / room —— 确认稿（2026-11-28）

> 状态：定稿（2026-11-28 用户确认；数据模型由 028-bots-table 落地）
> 出处：房间 ##42 的确认稿（原 `42-bot-session-domain` worktree）
> **这份是唯一口径。** 取代：
> - `2026-11-28-bot-session-domain.html`（v2 设计稿，内容已收进来，仅留作推理过程）
> - `2026-11-28-bot-per-task.md`（我的草稿，方案岔路已被下面的口径否掉）
> - `2026-11-27-bot-domain-model.md` 里「实例 = profile × room」那句与本稿冲突，按本稿为准。
>
> 用户 2026-11-28：「每个领域对象 task/project 自动创建一个 bot，即一个任务就是一个独立的 bot，
> 两个任务可以沟通，不是一个 profile 对应一个 bot。不然几百个任务的信息被几个 bot 无法承载。」

## 一、六条不变量

1. 一个领域对象（task / project）**自动拥有**自己的 bot，1:1、**不可更换**（换 bot = 丢历史）
2. 每个 bot **只有一条 session**（跨 room、含 remote，都是同一份）
3. room 是**公共事件容器**：消息落 room，「谁在哪个房间说过什么」永远可查
4. 进 session 的每条内容都带来源 `{roomId, seq}`；摘要带**来源范围**
5. **session 日志只追加**：压缩不是删原文，而是**追加一条 checkpoint** 划掉一段 seq；
   被折掉的原文仍在文件里（`raw` 视图能画删除线）。压缩只改变**投递视图** ——
   也就是「这次发给模型看哪些」
6. 进 room 只补「**尚未消费**的事件」，读水位按房记（与 session 里留着什么无关）

## 二、数据模型

| 表 | 关键列 | 作用 | 相对现在 |
|---|---|---|---|
| `bot_profiles` | id, type, name, instructions, model… | **出生模板**（task / project 各一套） | 不动，7 行 |
| `bots` | id, profile_id, domain_type, domain_id<br>`UNIQUE(domain_type, domain_id)` | 一个领域对象一个 bot；`domain_type='global'` 那份是全局助手 | 新增（46 个 task/project → 46 行 + 1 全局） |
| session（**jsonl 文件**） | 文件键 = bot_id；行 = checkpoint / 增量 | 该 bot **唯一一条**上下文；entries 带来源；不存读水位 | **不是建表**：会话已于 11-29 从 `session_state` 搬成 `~/.diy2/sessions/<room>__<bot>.jsonl`，要改的是**文件键与内容**（room 键 → bot 键、entry 加 source） |
| `bot_room_cursors` | (bot_id, room_id), last_seq | 「它在每个 room 读到哪」；重启回放靠它 | 新表，从 session 拆出 |
| `bot_attendances` | (room_id, bot_id), joined_at, left_at | 「出席过」。任务/项目房恒 1 行；会议室按会议生命周期 | 替代 `room_members` |
| `entities` | id, type | room = 这里的 task / project / meeting | 不动 |
| `entity_items` | seq, entity_id, item{author.id=bot} | room 的公共事件流 | 不动 |
| `deliveries` | (room_id, message_id, bot_id), state | 「这条送到谁」，按 room 算 | 不动 |
| `turn_facts` | (bot_id, turn), room_id, ended_at, usage | 结算行；号属于 bot（连续），room_id 记「这轮发生在哪」 | 键改成 (bot_id, turn) |

### session 里一条 entry

```jsonc
{
  "source": { "roomId": "task-mwlxxv3u", "seq": 51234 },  // 来自哪条 room 事件
  "turn": 319,                 // 这个 bot 的第 N 轮，跨 room 连续
  "message": { "role": "user", "content": [ /* … */ ] },
  "at": 1795793690233
}

// 压缩摘要：来源可跨多个 room，记范围而不是单个房名
{
  "kind": "summary",
  "sources": [
    { "roomId": "task-mwlxxv3u", "fromSeq": 50800, "toSeq": 51230 },
    { "roomId": "meeting-01",   "fromSeq": 100,   "toSeq": 128 }
  ],
  "content": "A 与 B 已确定统一用 Result 类型，错误码归 API 层。"
}
```

**摘要 + 源范围是不可拆的一对** —— 只存摘要不存范围，等于把事实抹了还留下一个无法核对的说法。

## 二·三、存储是**实现**，不是模型（2026-11-29 补）

这条排在数据模型之前，因为它决定「上面那张表到底描述的是什么」：

- **core 只认 store 接口**（`@diy-agent/session`），`createSession({})` **默认就是内存存储** ——
  session 是「一次对话」，活在内存里；要不要持久化由**装配器**决定（传实例，不传枚举，##480）
- `jsonl` / `sqlite` / `fs` 都是**装配器可选的持久化实现**，只负责「快照 + 审计」。
  `store-contract` 用同一批用例保证各实现行为一致（##506）
- **为什么必须留内存实现**：极端场景下 bot 要能工作在一个「除 model provider 外不依赖任何文件」
  的环境里 —— 典型是**安全模式的数据迁移**：迁移挂了就进不了 app，也就无法向 bot 求助，
  所以迁移工具要跑一个**精简版 bot**，依赖越少越不容易被自身问题拖死
- **core 不许依赖 jsonl 做逻辑（包括折叠）**：第一版让 jsonl 当单一事件源，
  结果是重构困难 + 性能差 —— 这是**复发过的病**。折叠是 core 在内存里算的投影

### 两处已定（用户 2026-11-29）

**① 精简 bot = 同一套内核 + 内存 store，不另写一个**

安全模式 / 迁移场景要的那个 bot，**能力是完整的**（人设 / 工具 / 技能都在），
唯一区别是**不持久化**（`createSession({})` 默认内存 store）。

- 好处：不需要维护第二套 bot；「精简」是装配差异，不是代码分叉
- 前提：core 真的不碰文件 —— 任何「顺手读个文件」的依赖都会毁掉这条路
- 判据：拿掉数据根（`DIY_HOME` 指向空目录）也能起、能对话、能跑工具

**② jsonl 可以被回放重建，但 core 不直接读**

| 角色 | 谁做 | 说明 |
|---|---|---|
| 快照恢复 | 装载器 | 读最后一个 checkpoint，最快路径 |
| **回放重建** | 装载器 | 从 jsonl 逐行重演出内存状态；**core 一行都不 import** |
| 审计 | 人 / 工具 | 只读，不参与逻辑 |

这条修正了 `persist.ts` 里「磁盘只做快照 + 审计、不回放」的旧说法 —— 回放可以有，
但它是**装载器的一项能力**，不是 core 的运行时依赖。

所以下文所有「表 / 文件」的说法，都是**某一种持久化实现**的形态，不是会话的本质。

## 二·四、两个视图（这条定死了压缩的边界）

`aggregate.ts` 已经这么实现，文档之前写反了：

| 视图 | 是什么 | 用途 |
|---|---|---|
| **投递视图**（默认） | 有 checkpoint 就从它开始，被它 `shadowed` 的原文不再出现 | 模型这次看到什么 |
| **raw 视图**（`raw: true`） | 原始日志，checkpoint 也只是一条记录 | UI 画「被压掉的划删除线」、事后追查 |

- checkpoint 是**追加**在日志末尾的，语义位置却在 `shadowed.fromSeq` —— 所以不能「从 checkpoint 那条往后切」
- 投递只取 `message` + `checkpoint` 两类。其它 kind **理论上在日志里、不提交** ——
  `aggregate.ts:434` 里 `external.event` 会写成 `kind:'notice'` 落进日志；
  但**实测全部会话文件里 notice / runtime 一条都没有**（diy2 这条路径没人用，
  job 通知走的是 room 事件 + `deliveries`）。所以当前事实是：
  **日志 ≈ 模型看到的 + checkpoint + 结构行（turn.start / append / tool.start）**
- 结论：**历史永不因为压缩而丢失**，丢的只是「这一轮提交给模型的 history」

## 二·五、现状 ←→ 目标（2026-11-29 实测，别按老文档想象）

<!-- numbers-ok: 「现在」列的数是 2026-11-29 体检时数的；会话文件数 = ls ~/.diy2/sessions，库里没有对应表，故不能进 stats 块 -->
| 项 | 现在 | 目标 |
|---|---|---|
| bot | 没有 `bots` 表（只有 `bots_v0` 归档）；成员靠 `membersOfType` 派生，**41 个任务房共用「任务助手」** | `bots` 表 47 行（46 领域 + 1 全局），建房时自动生成、不可换 |
| session | **50 个 jsonl / 43 个房间**，键 `<room>__<bot>` —— 同一个 bot 在 N 个房有 N 条记忆 | 每 bot 一个文件，跨 room 一条；entry 带 `source{roomId,seq}` |
| 出席 | `room_members`，每房 1 行快照 | `bot_attendances`（任务/项目房恒 1 行；会议室按会期） |
| 读水位 | 没有独立记录（隐含在 entries 里） | `bot_room_cursors (bot_id, room_id) → last_seq` |
| 结算 | `turn_facts (entity_id, turn_id, bot_id)` | `(bot_id, turn)` + `room_id` 记发生在哪 |

上面「现在」列会随数据长，实时值看这两块（`./sha.sh doc-stats <本文件>` 重生成）：

<!-- stats:tasks -->
| 指标 | 值 |
|---|---|
| 任务 | 58 |

采集：2026-12-04 10:03 · 库 `~/.diy2/diy2.db` · 查询 `select count(*) as n from tasks`
<!-- /stats:tasks -->

<!-- stats:projects -->
| 指标 | 值 |
|---|---|
| 项目 | 5 |

采集：2026-12-04 10:03 · 库 `~/.diy2/diy2.db` · 查询 `select count(*) as n from projects`
<!-- /stats:projects -->

## 三、为什么不能几个 bot 承载几百个任务

- **任务隔离**：几十个任务的工具输出 / 代码 / 结论挤进一份上下文，压缩只能反复丢细节，A 任务的知识变成 B 任务的噪声
- **人设冲突**：一套 instructions 不可能同时是「前端任务助手」和「后端任务助手」
- **责任边界**：这条发言是谁说的、这轮 token 算谁的、这个 worktree 是谁开的 —— 共用一个 bot 就都认不出

## 四、会议

会议室就是普通 room：把已有 bot 拉进来，**不是新建 bot**。各自 session 仍是一条，只是多了几段标着 `room=会议` 的内容；开完会删成员，**事件仍在**。

## 五、迁移（019 起）

<!-- numbers-ok: 同上一节：「现在」是按 2026-11-29 的盘点写的，实时数以 stats 块为准 -->
1. **给每个任务房 / 项目房各补建一个 bot**（当时的盘点是 41 / 5）：`bots` 按 task、project 各建一行（profile 取对应模板），`bot_attendances` 把每个房指向自己的 bot
2. **历史消息一个字不改**：它们标的是 `author.id=<当时那个 bot>`，历史上是谁就是谁。会话文件**不合并不搬运**（当时 50 个文件 / 43 个房间） —— 不同快照的 turn 不在同一条时间线上，可能重复、摘要还可能互相矛盾
3. **用 room 事件流重建 session**：原始记录优先；事件缺失才退回「带来源范围的摘要」；最后按实际导入量落 `bot_room_cursors`
4. **读水位从 session 拆到 `bot_room_cursors`**：重启回放按房各续各的，不重复 ingest 也不漏读

## 六、还没定的两件事

1. **配置页怎么列这些 bot**：左栏只列模板 + 从任务房间进「这个任务的 bot」，还是平铺列全部（46 条会很长）
2. **模板能不能删**：老消息的 `author.id` 指着模板，删了就是「数据在、界面丢」；建议禁删，只许改名 / 改指令

## 七、随之要改的账本条

| 单元 | 变化 |
|---|---|
| `bot-per-task` | 语义定案：**自动建、1:1、不可换**，且**要回填 46 个**（不是「按需」） |
| `session-per-bot` | 定案：一条 session 跨 room，entries 带 `source`，读水位拆到 cursors |
| `drop-primary-flag` | 仍依赖 bot-per-task（`route()` 的兜底要等「一房一 bot」到位） |
| `meeting-room` | 定案：普通 room + `bot_attendances`，不新建 bot |
| `tool-bots` | 不受影响 |
