# 2026-12-24 生产健康体检 bad/warn 项调查

> 状态：**候选**（调查结论 + 当次已落地的修复；数据读数为 2026-12-24 12:30–12:50 的 `/api/health`、`~/.diy/log/app/2026-12-24.log`、`~/.diy/diy2.db`、`~/.diy/log/profile/*.cpuprofile`）
> 来源：release 任务（#180）转发上线体检：`diy ops health` → verdict bad

## 1. 逐项结论

| 体检项 | 结论 | 依据 | 处置 |
|---|---|---|---|
| `lag` bad（1.0s~3.84s；更早 245.65s / 均值 24.74s） | **单位错（主因）+ 自伤 + 外部负载** | `app.ts` 把 loop-lag 的**毫秒**快照传给按**秒**判定的 `healthOf`：245.65ms 被印成「245.65s」、阈值按 0.5（>0.5ms 恒 bad）；实际那三次是 245.65ms / 3.84ms / 1.00ms（毫秒级，健康） | 输入字段改名 `lagMs` + 内部换算（**已在主线 #1261 合入**；本批 rebase 后采用其方案）；另修下面两件真问题 |
| 真 lag：30 秒一次的 0.5–1.7s 卡顿 | **真问题（监控自己）** | 凌晨 01–04 点每小时 40~52 次 `lag>=500ms`，间隔严丝合缝 30s；保存的 `.cpuprofile` 热点是 `node:inspector` 的 `post`（1038~1430ms/窗口）—— `profile-watch` 每 30s 轮转 `Profiler.start/stop` 阻塞主线程 | CPU profile 常开改为**默认关**，`DIY2_CPU_PROFILE=1` 才开（已改） |
| 真 lag：巨值（1795s / 692s / 558s） | **噪音（macOS 睡眠）** | `pmset -g log` 睡眠时长与 `lagMs=` 逐秒对上，cpuRatio=0% | `loop-lag` 判 `suspend` 不计入窗口（已改） |
| `maintenance` bad：`content-store-evict` 25s | **真问题** | `sweepBlobs` 串行 `stat` 18.5 万个 blob（184,101 个 < 10KB）；即使「无需淘汰」也要扫完 | 挪进 `maintenance-worker` 子进程 + stat 并发 16（已改） |
| `db` bad：3011MB | **真问题（历史数据 + FTS）**，不是过程数据泄漏 | `chat_entries` 886MB、`agent_session_messages` 720MB；FTS5 trigram 合计 ~1.37GB；`search_text` 冗余 ~289MB；`freelist` 仅 1.2MB | 见 §4 可执行方案（未擅自删数据） |
| `request` warn：458MB | **口径错位（旧格式遗留）** | `log/request/2026-12-12.jsonl.zst` 是换正文仓前的旧文件，之后不再写入；新正文仓在 `content/`（~1.5GB），按 `maintenance.json` 的 `maxGB=30` 管 | 改 `keepDays` 或手动删旧文件（见 §4）；不自动删 |
| `llm_wait` warn 15.9s/55s | **外部** | `diy2.llm.request` 上游模型耗时（provider 返回慢） | 无需处理 |
| boot warn：Langfuse 403 挂起 + spool 199 批 | **外部账号配额**，熔断生效 | `Ingestion suspended: Usage threshold exceeded`；`export-guard` 已 permanent 挂起、不再写 spool；199 批 844KB 冻结 | 升级套餐，或撤掉 `~/.diy/langfuse.json` / `LANGFUSE_*` 停掉这条出口 |
| boot warn：迁移 drift 18 条 | **噪音（历史迁移的兼容性修改）** | 已迁 142/142；18 条都是跑过之后为「老迁移在新 schema 下不报错 / 全局改名」改的（如 029 加 `columns().has` 守卫、`roomId`→`chatId`、flow 删除） | 不重放、不改库；保持提示即可（动了要新开迁移） |

## 2. `lag` 口径、单位错与三个真实来源

### 2.1 读数口径

- `loop-lag` 每 1s 一个 tick，每 10 tick 汇总一次 → `/api/health` 读**最近一个 10 秒窗口**的 max/mean/cpuRatio（不是累计值）。
- `LoopLagSnapshot.max / mean` 的单位是**毫秒**；而 `health.ts::healthOf` 的 `lag` 按**秒**判定（`>=0.5` bad、`>=0.1` warn）并印 `${x}s`。
- **2026-12-24 的 bug**：`app.ts` 直接把 `snapshot.max / mean` 传进去，
  - 245.65ms → 印成 `245.65s`，均值 24.738ms → `24.74s`；
  - `max >= 0.5` 用毫秒比较 ⇒ 几乎每个窗口都 bad（除非整窗 0ms）。
- 所以体检里三次「不同数字」其实是 **245.65ms / 3.84ms / 1.00ms** 三个健康窗口；当前 `/api/metrics` 也印证：`max: 51.29`（ms）对应 `/api/health` 印成 `51.29s`。
- 修法：`HealthInput.lagMs` 按毫秒入参（`max/mean/cpuRatio`），`healthOf` 内部 `/1000` 再比阈值/展示 —— 已由主线 `#1261` 合入（本批调查期间独立发现同一问题，rebase 后收敛到同一实现）。

### 2.2 修完单位后仍要处理的真实卡顿

今天 `[diy2:lag]` 日志 229 条（非 sleep）：

1. **`profile-watch` 自伤（主因）**：凌晨安静时段 01–04 点每小时 40~52 条，`lagMs` 0.6~1.7s，**间隔几乎精确 30s**。
   - 同期 `[diy2:profile]` 日志与落盘 profile 时间也踩在 30s 节拍上；
   - 解析 `.cpuprofile`：00:17 / 02:09 / 02:11 / 03:33 / 03:39 / 03:54 / 04:03 / 04:33 / 05:04 每份窗口里都有一笔 `post@node:inspector` 的 500~1430ms 自耗时，调用链 = `rotate ← sessionPost ← Session.post`；
   - 即 `startCpuProfileWatch` 每 30s 的 `Profiler.stop()/start()` 在真机进程里阻塞主线程 ~1s（隔离小进程实测只要 4~20ms，原因待查；现象与生产 profile 一致）。
   - 处置：装配层默认**关闭** CPU profile watch，排障时 `DIY2_CPU_PROFILE=1` 临时开。
2. **系统睡眠（噪音）**：10:43→10:55、10:56→11:05、08:56→09:26 的睡眠被醒来第一跳记成 691872ms / 557874ms / 1795306ms，cpuRatio≈0%。
   - 修法：`loop-lag` 新增 `suspendMs`（默认 60s）+ CPU 占比 < 5% ⇒ 记 `[diy2:suspend]`、丢弃睡眠前半窗，不进 max/mean/`systemBusy()`。
3. **整机负载（外部）**：07–08 / 12 点的 0.5–3s 尖峰与 `load1` 5–166 同现（同机 Chrome / 富途 / VS Code 等；8 核），cpuRatio 多为 10–40%（饥饿型）；少数 cpuRatio≥50% 的见 profile（如 07:27 spawn 647ms）。这一部分不是本进程能消掉的；`health` 的 hint 已指向 load / 同步 IO。
   - 另外调查期间的 `sqlite3 dbstat`（读 3GB 库 50s）也会把同机 IO 打起来，读数时要排除自己造成的干扰。

## 3. `content-store-evict` 25s

- 实机 `~/.diy/content/blobs` 有 **185,285 个文件**（184,101 个 < 10KB，共 769MB）；`content/requests` 788MB。
- `sweepBlobs` 对每个 blob 依次 `await stat()` 判 mtime；18.5 万次串行统计耗时 23~55s
  （`maintenance-runs.json` 里多轮 24.3~54.8s，每次都写「无需淘汰」），期间占满主进程 libuv 线程池 / 事件循环。
- **修复**：
  1. `sweepBlobs` 的 stat 改 16 并发；
  2. `content-store-evict` 像 `retention-content-sweep` 一样放进 `maintenance-worker` 子进程
     （主进程只读进度行；`WORKER_MAINTENANCE_JOB_IDS` 加它，health 只看失败、不再按耗时判 bad）。

## 4. 数据体积（db 3.0GB / request 458MB）

**DB 分表**（`dbstat`，总计 ~3.0GB；`sqlite3 -readonly ~/.diy/diy2.db`）：

| 对象 | 大小 | 说明 |
|---|---|---|
| `chat_entries` | 886MB / 248,263 行 | `item` 367MB（tool 行 141,929 条占 367MB）+ `search_text` 131MB |
| `agent_session_messages` | 720MB / 208,441 行 | `message` 316MB（out 205,691 条）+ `search_text` 158MB |
| `chat_entries_fts_*` | ~646MB | FTS5 trigram（data 436 + content 206） |
| `agent_session_messages_fts_*` | ~722MB | FTS5 trigram（data 463 + content 256） |
| 其余索引 / 小表 | ~50MB | freelist 只有 314 页（~1.2MB），不是空洞 |

- 增长拐点是 **12-20 的 `history-index`（迁移 128–130）**：给三张表加 `search_text` + FTS5 trigram，
  并回填 35 万行（`agent_history_index_state` 三个 source 都已 indexed）。FTS 索引本身 + 冗余 content + search_text 合计 ~1.6GB。
- 库文件之外还有一次性备份：`diy2.db.bak-roomvocab-20261215-123438`（455MB）、`backup/diy2-before-078-2158.db`（299MB）、
  `sessions.bak-roomvocab-...`（67MB）—— 健康报告的 footprint 不算它们。
- **可执行方案（按代价从低到高）**：
  1. **确认保留期**：`~/.diy/maintenance.json` 现在是 `archiveIdleDays=90 / toolKeepDays=90`（缺省是 30）。
     如果历史执行内容只需留 30 天，把它调到 30，`retention-content-sweep` 会按归档清 reasoning/tool 行与盘上 tool 输出（幂等、在子进程跑）。
  2. **清理旧格式请求件**：`log/request/2026-12-12.jsonl.zst`（457MB）+ `.idx.jsonl` 可直接删
     （旧格式已停写；`debug-log-prune` 现在 `keepDays=30`，要到 2027-01-11 才删）。删前按「删数据要人拍板」确认。
  3. **压缩 FTS 存储（后续迁移）**：FTS 表 `content` 里是 `search_text` 的副本（~462MB），改 `contentless` 或外部内容表可省这部分；
     trigram 索引本体（~899MB）随文本量线性增长，彻底办法是缩短 tool/历史保留期或只对部分来源建索引。需要新迁移 + 重建，单独排期。
  4. **VACUUM 暂不需要**：freelist 只有 1.2MB；真要 VACUUM 需停服/留足双倍磁盘（~3GB）空间。
- **`request` warn 为什么是口径错位**：`health.ts` 的 `DATA_BUDGETS.request=512MB` 只算旧目录 `log/request/`；
  新正文仓 `content/requests`（788MB）+ `content/blobs`（769MB）由 `content-store-evict` 自己按预算管
  （`maintenance.json` 设了 `maxGB=30`、`blobKeepDays=30`）。所以 458MB 是**旧文件单日残留**，不是现在的写入增长。

## 5. 顺带修掉的观测小 bug

- `footprintOf` 的 `spool` 项原先只 `readdir` 第一层，而 spool 按出口分子目录（`spool/langfuse/<批次>`），
  导致 199 批 844KB 被报成 `0 files / 0 bytes`；现改为递归统计（限深度 4），与 `DATA_BUDGETS.spool=32MB` 对得上。

## 6. 后续（2026-12-24 批 2）

- 用户裁定：外部服务（Langfuse / Bugsink）归 dev，主 app 只写标准 OTel（本地文件 + 标准 `OTEL_EXPORTER_OTLP_*`）。
  主 app 已删 Langfuse/Logfire 专属凭证读取、spool/熔断/受管服务页与 CLI、前端 Sentry/Bugsink 注入；
  `~/.diy` 里的 `langfuse.json` / `log/trace/spool` / `monitor` / `services` 已清。
- FTS contentless 迁移（143 `fts-contentless`）：把三张 FTS5 表的 `*_content` 副本去掉（保留 trigram 索引与触发器），
  真机副本演练通过（~5 分钟一次性重建）；`~/.diy` 库文件在迁移后可用 `VACUUM` 回收空闲页。
- 旧格式请求件 `~/.diy/log/request/2026-12-12.*`（457MB）已直接删除。
- 保留期（`maintenance.json` 的 archiveIdleDays/toolKeepDays）本次未改。
