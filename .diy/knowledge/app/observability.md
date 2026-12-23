---
desc: 健康与观测怎么查（/api/health · diy2 ops health · /metrics · 前端 RUM）
updated: 2026-12-15
---

## when

**什么时候用它**：有人问「这台实例为什么慢 / 是不是卡死了 / 前端是不是崩了」，或者你自己怀疑「是不是我这一轮把实例拖慢了」。

顺序**永远是**：先结论（`diy2 ops health` 或 `GET /api/health`）→ 再看图（`/metrics` 或外部面板）→ 最后才 `diy2 traces inspect` 看某一轮到底发了什么。**不要一上来就翻 span**：本次事故（2026-12-11，会话日志被观测数据灌到 1.5GB、事件循环每步冻结 6~9s）正是「先看结论」能一眼定位、翻 span 反而看不出来的。

## health-api

`GET /api/health`（本实例）→ **一句话结论 + 需要动的几条 + 最慢的几项**：

```json
{"verdict":"bad","checks":[{"level":"bad","what":"lag","detail":"事件循环最大延迟 1.00s（均值 0.345s，CPU 占比 27%）","hint":"CPU 不高却在等 → 多半是同步 IO"}],
 "data":{"entries":[{"kind":"sessions","bytes":1865,"largest":{"name":"proj_diy.jsonl","bytes":1865}}]},"slowest":[{"name":"diy2.llm.request","ms":7300}]}
```

- `verdict`：`ok` / `warn` / `bad`。**`checks` 只列需要动的**（健康时为空，不拿一堆 ok 淹掉警告）
- `check.what` 是机器可读的项名：`lag` / `session_file` / `sessions` / `trace` / `request` / `profile` / `data_total` / `db` / `rss` / `slow_span`
- `slowest` 来自内存 span 环，**已排掉 `diy2.turn` / `diy2.step`**（容器 span 永远最"慢"，却指不出可行动的东西）
- `hint` 里给的是下一步（「自己在算还是在等」「去哪个视图看」），照着做即可

## ops-cli

`diy2 ops health` —— **bot 自己用**，回一句人话：

```
健康：bad · lag —— 事件循环最大延迟 1.51s（均值 0.384s，CPU 占比 7%）｜CPU 不高却在等 → 多半是同步 IO / 系统层面的停顿
```

- 缺省读 `<home>/app.port` 找到实例，打它的 `/api/health`
- `--port N` 显式指定（多实例并存时用）；`--port 0` = 只读数据体积（**实例没跑也能用**，`diy2 stop` 之后照样能问）
- `--json` 走全局开关，拿结构化结果

## restart-storm

**「启动一会就挂，但页面和接口都正常」先看这里**：多半不是崩，是有人在外面循环拉起它。

三处同源（都读 `<home>/log/boot.jsonl`，见 `pkgs.ts/app/diy2-observability/src/boot-history.ts`）：

```text
[diy2:boot] 由 node ./bin/diy2 web --detach --restart ← /bin/bash -c sleep 20; … ← launchd 拉起
[diy2:boot] 启动风暴：最近 10 分钟已启动 12 次，平均存活 21.1s｜有外部 keepalive 在循环拉起…
```

- `GET /api/health`：`checks[].what = "restarts"`。判据看**形状**：平均存活 < 60s（上一任根本没活过）
  或 10 分钟内 ≥6 次 = `bad`；只是 10 分钟内 ≥3 次 = `warn`（手动 restart 两三下也会到这里）
- `GET /metrics`：`diy2_boots_recent{window="10m"}` / `diy2_boot_avg_uptime_seconds`
- `diy2 ops health`：结论里直接带上面那句；macOS 上额外列出 `gui/<uid>` 与 `user/<uid>` 两个域里
  label 带 `diy2` 的 launchd job（ssh / 非 Aqua 会话的 job 落在 `user/<uid>`）

**别用 `launchctl submit` 做「延迟重启一次」**（2026-12-12 的事故）：submit 的 job 默认
**keepalive**，命令一退出就被重跑 —— 「20 秒后重启一次」于是变成每 21 秒一次 SIGTERM，
5 小时 171 次。要「改完 build 换产物、又不杀调用者」用 `diy2 web --after 20`
（**已有实例时**先返回，到点由独立进程停旧起新；没有实例时按普通启动、强制后台）。
它不依赖 launchd，也不靠 keepalive。

拆：`launchctl bootout <domain>/<label>`（`diy2 ops health` 会给出域与 label）。

## metrics

`GET /metrics`（Prometheus 文本，外部抓取用）。看这几条就够定位「慢在哪」：

| 指标 | 什么时候看 |
|---|---|
| `diy2_event_loop_lag_max/p99/mean` | **慢的第一证据**。>0.5s 说明真卡过 |
| `diy2_event_loop_cpu_ratio` | 归因：≈1 = 本进程在算；≈0 = 在等 IO / 被系统饿死 |
| `diy2_event_loop_stalls_total{verdict=self\|starved}` | 卡了多少次、性质是什么 |
| `diy2_data_bytes{kind}` / `diy2_data_total_bytes` | sessions / trace / request / profile / spool / backup 各多大 |
| `diy2_journal_largest_file_bytes{bot}` | 最胖的会话日志 —— **它决定轮末 `commit()` 整份重写的耗时** |
| `diy2_rpc_server_duration_seconds` / `diy2_op_duration_seconds` | 哪个方法 / 哪类同步重活在占时间（直方图，取 p95） |
| `diy2_db_size_bytes{db_file}` | 库本身不该胖（胖了 = 又有过程数据被写进业务表） |

面板：`docs/observability/diy2-grafana.json` 直接导入 Grafana（Prometheus 抓 `/metrics` 即可）。

## rum

**前端（renderer）崩了 / 白了 / 点了没反应**，服务端指标看不见 —— 这条走前端监控：

- 后台是 Sentry 协议；当前用法是自建 **Bugsink**（单进程 + SQLite，无 PG/Redis/Docker）。
  它的**生命周期由 dev 项目管**（2026-12-15 · #101：dev 启动即拉起 + 自愈，`./sha.sh bugsink`，说明见 `dev/docs/bugsink.md`）；
  diy2 这边只在 `~/.diy2/services/bugsink/service.json`（`autoStart:false`）里留着 dsn / 端口，
  服务在跑时 `/api/info` 的 `monitor` 取它（`pkgs.ts/app/diy2-runtime/src/monitor-config.ts`）
- **开关**：实例启动时给 `DIY_SENTRY_DSN`（服务端经 `/api/info` 的 `monitor` 字段下发给前端）。**不配就完全不启用**：不初始化、不挂钩子、不多一个请求
- 四类事件：未捕获异常 / `unhandledrejection`（Sentry 默认集成）；**卡顿**（定时器漂移 >1s，10s 内不重复，「未响应」的 web 版）；手动 `reportError(err, ctx)`；面包屑 `breadcrumb(msg, data)`
- dev 下可直接在控制台打：`window.__diyMonitor.reportError(new Error('x'), {where:'export'})` / `.breadcrumb('点了导出')`；`.lastDrift` 能看到最近一次漂移量
- 事件里带 `environment` 与 `release` —— 没有这两个，lab 与生产的同一个错误会糊成一条，也回答不了「是不是这次升级引入的」

## budgets

`pkgs.ts/app/diy2-observability/src/health.ts` 的 `DATA_BUDGETS`（一处定义，指标/自检/文档都读它）：

| 数据 | 预算 | 超了会怎样 |
|---|---|---|
| 单个会话日志 | 16MB | `commit()` 整份重写，轮末卡顿随体积线性涨（461MB 实测 6~9s；2.77MB 是 55ms） |
| `sessions/` | 128MB | 打开会话要读它 |
| `log/trace/` | 64MB | 按天轮转留 5 份 |
| `log/request/` | 512MB | 含完整 prompt，另有保留期 |
| `log/profile/` | 256MB | 一份几十 MB，无上限时堆到几百 MB |
| 观测类合计 | 2GB | 先看哪类最大；`backup/` `migration/` 是一次性死数据 |

**超预算只 warn**（启动行 + `/api/health` + 指标），不自动删 —— 删数据要人拍板。

## boundary

**观测数据不许进业务存储**（2026-12-11 的教训）：那次把每次模型请求的逐条摘要写进了 `sessions/<bot>.jsonl`，
被当作 sidecar 在每次 `commit()` 保留 → 1.5GB，每步冻结 6~9s。判据：
- 业务存储 = `sessions/*.jsonl`、`diy2.db`；观测 = `log/trace`、`log/request`、`log/profile`、`/metrics`
- 每步都跑的写路径上**不许做 O(文件大小) 的活**（整份读 / 整份解析 / 整份重写）
- 观测是旁路：超预算只许丢自己，不许拖慢主路径（fail-open）

（见 PR #842 / #878 / #887；全量设计与选型在 `docs/observability/README.md`）
