# diy2 卡顿调查：会话日志整份重写（2026-12-11）

> 状态：定稿。2026-12-11 已按修法 A 落地（request 记录移出会话日志）；B/C/D 见文末。

## 一句话

卡顿不在 UI、也不在 SQL —— 是**几个 agent bot 的会话日志（`.jsonl`）长到了 140~476 MB**，
而「每轮结束」和「打开房间」都要**把整份文件读一遍、JSON.parse 一遍、再整份写回去**，
全程同步跑在主线程上。一次就是 3~10 秒的全局冻结，期间所有请求排队，
人看到的就是「切任务/发消息极为卡顿」。

## 证据一：卡顿是全局的，且是本进程在算

`~/.diy2/log/app/2026-12-11.log` 的 `[diy2:lag]` 行（`cpuRatio=100%` = 本进程自己吃满 CPU）：

<!-- numbers-ok: 下面的数字全部抄自 2026-12-11 的 diy2:lag 日志行 -->
| 时刻 | 单次冻结 |
|---|---|
| 13:25:25 | **23034 ms** |
| 13:04:11 | 7160 ms |
| 13:35:43 | 7244 ms |
| 13:28:27 | 5808 ms |
| 13:07:53 | 4577 ms |

`load1` 同时只有 5~7（8 核），所以不是被机器饿死；`rssMb` 在 300 MB~2.6 GB 之间剧烈跳 ——
每次重写都在造一份几百 MB 的字符串和临时文件。<!-- numbers-ok: 上面的数字全部抄自 2026-12-11 的 diy2:lag 日志行 -->

## 证据二：这些冻结 60% 的 CPU 在会话日志的读写解析上

`~/.diy2/log/profile/` 是 kernel 自带的卡顿归因（`profile-watch.ts`：只在卡了才落盘）。
把今天 70 份 profile 的采样按函数自耗时求和：<!-- numbers-ok: 2026-12-11 当日 profile 文件数 -->

| 函数 | 占全部采样（含 idle） |
|---|---|
| `readFileSync` | 4.5% |
| `readFileUtf8` | 3.3% |
| `parseJournal`（3 处行内热区） | 5.3% |
| `writeFileUtf8` + `writeFileSync` + `commit` | 5.7% |
| `(garbage collector)` | 2.3% |
| **合计** | **≈ 21%（= 非 idle 时间的 ~60%）** |

<!-- numbers-ok: 由 ~/.diy2/log/profile/cpu-2026-12-11*.cpuprofile 70 份聚合 -->

调用点排行（同一批 profile，把日志工作归到最近的业务帧）：

| 调用点 | 累计阻塞 |
|---|---|
| `runTurnBody`（轮末 `journal.commit()`） | **166.7 s + 55.8 s + 13.5 s** |
| `writeAtomic`（整份重写） | 81.6 s + 23.8 s + 6.5 s |
| `chat.requests`（RPC，读会话日志） | 30.3 s |
| `load()`（造房间 actor 时重放会话） | 30.1 s + 21.5 s + 18.5 s |

## 证据三：文件为什么这么大 —— 99% 是 `request` 记录

<!-- numbers-ok: 下面这一行与表格的数字抄自 2026-12-11 的 du / JSON 统计 -->
`~/.diy2/sessions/*.jsonl` 共 **1.4 GB / 77 个文件**，前四个：
| 文件 | 大小 | 其中 `type:"request"` |
|---|---|---|
| `01a2227a-….jsonl` | 476 MB | 4519 条 · **460 MB** |
| `01a21533-….jsonl` | 319 MB | 3094 条 · 304 MB |
| `01a249a4-….jsonl` | 245 MB | 3156 条 · 243 MB |
| `01a2591b-….jsonl` | 141 MB | 1934 条 · 140 MB |

`request` 是 u142 的「每次模型请求实际发了什么」：每个请求一行，行里带**当时上下文里每条消息的
preview / 指纹 / 字节数**。会话越长，每条记录越大（平均 96 KB），记录数又随轮数线性增长 ⇒
**文件是二次增长**。它们还是 `SIDECAR_TYPES`（`session-journal.ts:255`）——
`commit()` 重写时**逐条保留**，于是压缩/收尾永远不会让它变小。

## 证据四：代码路径（三处整份 I/O，全部同步）

1. **轮末 commit —— 每轮都整份重写**
   `session.ts:1769` 在 `finally` 里无条件 `journal.commit(...)`；
   `session-journal.ts:757` 的 commit = `sidecarLinesOf(file)`（**全文件 readFileSync + parseJournal**）
   `+ 整份 writeAtomic`（`writeFileSync` 一个新文件再 rename）。

   本机实测（同一个 461 MB 文件，warm cache）：
   `readFileSync` 2.6~3.4 s、`JSON.parse` 2.6~4.8 s、写 424 MB 0.52 s
   ⇒ **一次 commit ≈ 6~9 s 主线程冻结**。3 个重 bot 同时跑，就是连续几次这样的冻结。
   <!-- numbers-ok: 本机 node 直接读该文件 + 逐行 JSON.parse 的实测，2026-12-11 -->

2. **打开房间 / 发消息时造 actor —— 读两遍**
   `roomOf()` 懒建 actor 时 `sessionOf()` → `journal.load()`：
   `repairTornTail()` 先整份读一遍（只为看最后有没有换行），然后 `load()` 再整份读一遍 + 解析 + 重放。

3. **`chat.requests`（上下文/请求构成面板）—— 读全房间每个成员的整个文件**
   `app.ts:2154`：`ReadFileSync + parseJournal` 全部成员的整份日志，只为取最近 60/200 条。

另外两处小账：`prepare()`（首次写之前）也是整份读；`sessions` 之外，`~/.diy2/log/profile/`
已经堆了 1293 份 profile / 490 MB 没人清理。<!-- numbers-ok: 2026-12-11 本机 du / ls 实测 -->

## 为什么表现为「切任务和发消息」都卡

冻结发生在**事件循环**上，不是一个房间的事：任何一次轮末 commit 都把整台实例的所有请求按在地上，
侧栏刷新 `rooms.list`（实测 87~236 ms）、`chat.history`、`units.artifacts` 全部排队。
13:25 那次 23 s 冻结里，`chat.history` 的 trace 记的是 **4722 ms** —— 它自己没问题，是被堵住的。

顺带发现：冷房间造 actor 时 `store.saveRoom()` 会写库，并发写多的时候偶发
`Error: database is locked`（实测 `chat.history` 直接返回这个错误）。

## 修法（按收益排序，待定）

**A. 让 `request` 记录不再进会话日志（收益最大）**
- 挪到独立的滚动文件 `sessions/<bot>.requests.jsonl`（按大小/条数滚动，保留最近 ~20 MB），
  或干脆只留每轮最后一条；面板读它，不读主日志。
- 存量一次性清理：按 bot 重写成 checkpoint（476 MB → ~1.6 MB），1.4 GB 能降到几十 MB。
- 代价：面板只能看到最近 N 轮（符合「过程留档」本意，现在其实谁也翻不动 4500 条）。

**B. commit 不再整份重写**
- 现语义是「文件里只有一条 checkpoint」；改成 append 一条新 checkpoint，`replayJournal` 取最后一条
  （并且丢弃它之前的全部内容），只在文件超阈值时真正压缩。
- 需要确认所有读端（`load` / `chat.requests` / 迁移脚本）对「多条 checkpoint」的处理。

**C. 读路径只读该读的部分**
- `repairTornTail()` / `prepare()` 只读尾部 64 KB 判断换行；
- `chat.requests` 流式逐行读、只 `JSON.parse` `type:"request"` 的行（或从 A 的滚动文件读）。

**D. 收尾**：`log/profile` 加个上限（比如保留最近 100 份）。

## 怎么算修好

同一台机器、同样的并发：
- `[diy2:lag]` 单条最大值 < 500 ms（现在有 23 s）；
- 轮末 `commit` 耗时 < 50 ms（现在 6~9 s）；
- `~/.diy2/sessions` 总体积 < 100 MB（现在 1.4 GB）；
- 切任务的 `chat.history` p90 < 150 ms。
