# 会话存储体检（2026-11-29）

> 用户：「session 的事情我觉得非常严重，需要调查当前存储和老 diy 的做法，再看下 dsh 的做法，貌似真的很乱。」
> 结论先说：**乱是真的，但「内存 / 文件两套」不是乱 —— 那是刻意的设计。**

## 〇、设计意图（用户 2026-11-29 口述，先定这条，其余都服从它）

1. **store 抽象本来就是为了「内存 / 文件」切换**
2. 有个极端场景必须留着：**bot 要能工作在一个除 model provider 外不依赖任何文件存储的环境里**。
   典型是**安全模式下的数据迁移** —— 迁移挂了就进不了 app，也就没法向 bot 求助，
   所以迁移等工具需要一个**精简版 bot** 独立工作。依赖越多，越容易被自身的问题拖死（因为本来就在迁移）
3. **core 不许依赖 jsonl 做逻辑**（包括折叠）。第一版就是让 jsonl 当单一事件源，
   结果是重构困难 + 性能差 —— 这条是**复发过的病**，不能再来一次

对应到代码：`@diy-agent/session` 的 `createSession({})` **默认就是内存存储**；
要不要持久化由**装配器**决定（装配器传实例，不传枚举，##480 用户裁决）；
`store-contract` 用同一批契约测试保证各实现行为一致。**这套设计是对的，别动。**

## 一、diy2 现在有几套会话实现

| # | 位置 | 形态 | 状态 |
|---|---|---|---|
| 1 | `pkgs.ts/agent/bot/src/persist.ts` | 内存优先；磁盘 = 快照 + append-only 审计日志 | **现役**（45 处外部引用） |
| 2 | `pkgs.ts/agent/bot/src/aggregate.ts` | 一条只追加日志 + checkpoint/raw 双视图 | **现役**（会话语义在这） |
| 3 | `pkgs.ts/agent/store-jsonl` | 按大小切桶 + `index.json` 定位 | **零 import（真死）** —— 之前按路径字面 grep 数出 13 处是误报 |
| 4 | `pkgs.ts/agent/entity-runtime/src/session-file.ts` | 把 entries 正文写 `<数据根>/sessions/<roomId>__<botId>.**json**` | **仍在被调用**（`room.ts:891 saveSession`），但目录里 0 个 `.json` |
| 5 | `pkgs.ts/agent/bot/src/store-fs.ts` | `<home>/bots/<id>/bot.json` + `<sessionsDir>/<sessionId>/bot.json` | **外部引用 0 处 = 死的** |

磁盘实际只有一种文件：`~/.diy2/sessions/*.jsonl`（50 个 / 43 个房间），行类型 `checkpoint` / `turn.start` / `append` / `tool.start`。

### ⚠️ 最严重的一条：会话有两个写者，其中一个是哑弹

```
db.ts:907   CREATE TABLE IF NOT EXISTS session_state (...)
db.ts:2199  saveSession()  → INSERT INTO session_state ...
room.ts:891 this.deps.store.saveSession(this.id, botId, snapshot)
```

而真库里 **`session_state` 不存在**（`sqlite_master` 查为 0，11-29 迁 jsonl 时退役）。

推论：**下次启动 `CREATE TABLE IF NOT EXISTS` 会把表重新建出来**，同一份上下文就有两条写路径：

- `bot/src/persist.ts` → `sessions/<room>__<bot>.jsonl`（现在真正在跑的）
- `room.ts` → `saveSession()` → `session_state` + `sessions/<room>__<bot>.json`（复活后开始写）

键一样、语义不同（事件日志 vs 快照 blob），恢复读哪个取决于谁先谁后。**没有找到 `DROP TABLE session_state` 的迁移。**

### 具体乱在哪

1. **键不统一**：文件名 `<room>__<bot>`（room 维度）· `store-fs` 用 `sessions/<sessionId>/`（session 维度）· `session-file` 用 `.json`（快照维度）。三套命名互不兼容
2. **「谁是真相」被写反过一次**：`persist.ts` 写的是「内存是唯一真源，磁盘只做快照 + 审计」——
   这符合设计意图。但后续讨论里把它当成「文档过时」想改成「日志是真相」，**那是反的**：
   core 必须能在纯内存下跑，jsonl 只能是装配器注入的持久化实现之一。折叠（checkpoint 视图）
   是 **core 在内存里算的投影**，不是 jsonl 的语法特性
3. **没有格式版本**：文件里没有 `formatVersion`。dsh 有 v0→v4 的迁移链；我们格式一变只能靠 `if (obj.type === 'checkpoint')` 猜
4. **没有崩溃语义**：尾部被截断（断电 / 磁盘满）会怎样 —— 没有 torn-tail 恢复，也没有校验和
5. **压缩策略混在聚合里**：`aggregate.ts` 同时管「日志」「投递视图」「自动压缩触发」，三件事绑在一个类里

## 二、老 diy（Python 归档）怎么做的

```
session_id = f"pi-{task_uri}" / f"agent-{task_uri}"      # pkgs/diy-core/src/diy/core/pi_agent.py:130
history    = agent.history                                # 内存里的消息线
```

- 粒度是「**每个任务一个 agent**」—— `agent-{task_uri}`，这反而比现在的 `<room>__<bot>` 更接近「一领域一 bot」的目标模型
- 历史在内存里增量追加，持久化交给 pi 自己的机制
- 没有「跨房间」「投递视图」「压缩抽样」这些概念 —— **简单，但它不解决多房间问题**

## 三、dsh 怎么做的（值得抄）

`~/git-ref/deepseek-harness/packages/session/` 一共 **25 个包**，把会话拆得很干净：

| 层 | 包 | 职责 |
|---|---|---|
| 接口 | `session-persistence` | 持久化抽象（只认逻辑 `SessionEvent` 流） |
| 后端 | `session-persistence-jsonl` / `-sqlite` | 二选一；jsonl 是默认 |
| 格式 | `session-format` + `-v0-to-v1` … `-v3-to-v4` + `-format-catalog` | **历史格式代际不可变**，每代一个迁移包，catalog 列全部支持的版本 |
| 派生 | `session-projection` / `-projection-cache` | 视图从事件流推，不写回日志 |
| 策略 | `session-checkpoint-policy` | 压缩/检查点策略单独成包 |
| 其它 | `session-title*` / `session-stats` / `session-telemetry` / `session-turn-outline` | 各自独立 |

jsonl 后端的自述（原文要点）：

- 每会话**一条 append-only JSONL**，默认 **Zstandard 帧 + 校验和**，关压缩时就是纯文本行
- **格式迁移、压缩、历史解码、崩溃恢复都是存储内部细节**，上层只看到 `SessionEvent` 流
- 带 **torn-tail 崩溃恢复**、懒物化、历史格式迁移
- 只需要一个配置：root 目录

## 四、对照结论

| 维度 | diy2 | 老 diy | dsh |
|---|---|---|---|
| 键 | room×bot（3 套写法） | task_uri | sessionId（唯一） |
| 真源 | 说法矛盾（内存 / 日志） | 内存 | **日志**（append-only） |
| 格式版本 | 无 | 无 | v0→v4 + catalog |
| 崩溃恢复 | 无 | 无 | torn-tail + 校验和 |
| 压缩 | 混在聚合里 | 无 | 独立策略包 |
| 派生视图 | 有（投递/raw）但和日志同一个类 | 无 | 独立 projection 包 |

**diy2 事实上已经到了 dsh 的 60%**（append-only + checkpoint 折叠 + raw 视图），差的是：**把死的实现删掉、把版本号加上、把「谁是真相」说成一句话。**

## 五、建议（按这个顺序）

**A. 先拆哑弹**（与设计意图无关，纯事故）
`db.ts:907` 建 `session_state`、`room.ts:891` 调 `saveSession()`，而真库这张表已退役删除 ——
下次启动会被重新建出来，同上下文出现两个写者。清掉建表 + `saveSession`/`loadSession` +
`session-file.ts`（它写的是 `.json`，目录里 0 个）。

**B. 分清「未接线」与「死」**
- `bot/src/store-fs.ts`：零 import，且它的形态（`sessions/<sessionId>/bot.json`）与现有装配不符 → **真死，删**
- `store-jsonl`：按大小切桶 + index —— 它**符合**「装配器可选的持久化实现」这个设计，
  只是**当前没被装配**。要么接上（如果确实需要分桶），要么在包头标「未接线」。
  **不要因为「没人 import」就删掉一个设计上合法的实现**

**C. 键统一到 bot_id**（`session-per-bot` 那条）—— 与存储实现无关，是语义层

**D. 持久化格式带版本号**：文件首行一行 JSON 写 `formatVersion`。
注意：**版本号只属于「文件实现」**，core 不认它 —— 否则又变成 core 依赖 jsonl

**E. 一律不做**：不把折叠逻辑下推到 jsonl；不让 core import 任何存储实现

## 六、待确认

- 第 1 步「删死代码」要不要现在做（会动 `db.ts` 的 session 保存路径）
- 第 3 步的版本号，是「文件首行一行 JSON」还是「扩展名带版本」（dsh 用目录 + catalog）
