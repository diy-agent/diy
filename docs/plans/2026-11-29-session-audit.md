# 会话存储体检（2026-11-29）

> 用户：「session 的事情我觉得非常严重，需要调查当前存储和老 diy 的做法，再看下 dsh 的做法，貌似真的很乱。」
> 结论先说：**乱是真的，而且不是设计分歧，是几套实现同时活着、没人认领。**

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
2. **两套「真相」说法**：`persist.ts` 说「内存是唯一真源，磁盘只是快照 + 审计」；`aggregate.ts` 说「日志只追加、视图按 checkpoint 折叠」（日志是真相）。**这两句不能同时成立**，而它们同时写在注释里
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

## 五、建议（按顺序，都不大）

1. **先拆哑弹**（最高优先）：清掉 `db.ts` 的 `session_state` 建表、`saveSession` / `loadSession`、`room.ts:891/1131` 的调用、`session-file.ts`。留着 = 下次重启多出一个写者
2. **删死包**：`bot/src/store-fs.ts`、`store-jsonl`（两者都是零 import）
3. **说死一句话**：`persist.ts` 改成「日志是真相，内存是缓存」，与 `aggregate.ts` 统一
4. **加 `formatVersion`**：文件首行写版本，做一个 catalog（照 dsh，但**先只支持 v1**，不预先造 5 个迁移包）
5. **键统一到 bot_id**（这本来就是 `session-per-bot` 那条）
6. **拆包**（可选，最后做）：压缩策略 / 视图 projection 从 `aggregate.ts` 里拆出来

## 六、待确认

- 第 1 步「删死代码」要不要现在做（会动 `db.ts` 的 session 保存路径）
- 第 3 步的版本号，是「文件首行一行 JSON」还是「扩展名带版本」（dsh 用目录 + catalog）
