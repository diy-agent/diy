# diy 健康监控：采集内置，展示与告警外置

> 起因（2026-12-11）：会话日志被观测数据灌到 1.5GB，事件循环每步冻结 6~9 秒，
> 而界面上什么都看不出来 —— lag 只说明「慢过」，没有一条说「慢是日志涨出来的」。
> 所以这里只回答三件事：**现在健不健康、哪一项慢了、下一步看什么**。

## 三层分工（不要合并）

| 层 | 放在哪 | 为什么 |
|---|---|---|
| **采集** | diy 进程内（`server/health.ts` + `server/loop-lag.ts`） | 事件循环延迟、RSS、每类数据体积这些**只有进程自己能测**；命令行里测到的只是命令行自己 |
| **判断** | 同一处（`healthOf` 纯函数） | 「数据涨了 → 每轮收尾要整份重写」这层因果写进代码才有用；写进面板只能靠人记 |
| **展示 / 告警** | **外部**（Grafana / VictoriaMetrics）；bot 走 `/api/health` | 业务进程自己卡住时自己看不见；面板挂掉不该影响业务 |

## 三个入口

### 1. `GET /api/health` —— 给人和 bot 的一句话结论

```json
{
  "verdict": "bad",
  "checks": [
    { "level": "bad", "what": "lag", "detail": "事件循环最大延迟 1.00s（均值 0.345s，CPU 占比 27%）",
      "hint": "CPU 不高却在等 → 多半是同步 IO / 系统层面的停顿" },
    { "level": "bad", "what": "slow_span", "detail": "最慢一项 diy.llm.request 7.3s（trace 75b4c2a9）" }
  ],
  "data": { "entries": [{ "kind": "sessions", "bytes": 1865, "largest": { "name": "proj_diy.jsonl", "bytes": 1865 } }] },
  "slowest": [{ "name": "diy.llm.request", "ms": 7300 }]
}
```

- `checks` 只列**需要动的**条目（健康时为空，不拿一堆 ok 淹掉警告）
- `slowest` 来自内存 span 环，排除了 `diy.turn` / `diy.step` 这类容器 span（它们永远最“慢”，却指不出东西）
- 体积读数有 15 秒缓存 —— 观测自己不许变成热路径
- `lag` 的窗口是**最近 10 个 tick（tick=1s → 10 秒窗口）**的 max / mean / cpuRatio：不是进程启动以来累计，
  所以不同时刻读到的数本来就会变；输入是**毫秒**（`lagMs`），判定与展示按**秒**；
  **系统睡眠 / 进程挂起不计**（墙钟间隔 ≥ 60s 且 CPU 占比 < 5% → 记一行 `[diy:suspend]` 并丢弃睡眠前的半窗，见 `loop-lag.ts`）
- CPU profile 采集默认**关**（`DIY_CPU_PROFILE=1` 才开）：真机上它每 30s 轮转一次 `Profiler.start/stop`，
  实测阻塞主线程 0.5~1.7s，自己会成为 lag 来源（2026-12-24 调查见 `2026-12-24-health-investigation.md`）

### 2. `diy ops health` —— bot 自己用

```bash
diy ops health --home ~/.diy            # 读 <home>/app.port，打 /api/health（--home 必传）
diy ops health --home ~/.diy --port 5192 # 显式指定
diy ops health --home ~/.diy --port 0    # 实例没跑：只报数据体积（读文件系统，不需要进程）
```

退出即给一句话，例如：`健康：bad · lag —— 事件循环最大延迟 6.50s（…）｜CPU 不高却在等 → …`

### 3. `GET /metrics` —— 给外部监控抓

新增（u56）：

| 指标 | 含义 |
|---|---|
| `diy_data_bytes{kind}` / `diy_data_files{kind}` | sessions / trace / request / profile / spool / backup / migration 各多大 |
| `diy_data_total_bytes` | 观测类合计（spool 不重复算） |
| `diy_journal_largest_file_bytes{bot}` | 最胖的会话日志（决定轮末 `commit()` 的成本） |
| `diy_journal_file_budget_bytes` / `diy_data_budget_bytes{kind}` | 预算线，图的阈值线就是它 |

已有：`diy_event_loop_lag_{max,p99,mean}`、`diy_event_loop_cpu_ratio`、
`diy_event_loop_{stalls,blocked}_total{verdict=self|starved}`、`diy_db_size_bytes{db_file}`、
`diy_rpc_server_duration_seconds` / `diy_op_duration_seconds`（直方图）、`diy_rss_bytes`。

## 人看：Grafana 导入一个 JSON 就够

```bash
# 1) 抓取（Prometheus / VictoriaMetrics 任一）
scrape_configs:
  - job_name: diy
    static_configs: [{ targets: ['127.0.0.1:5192'] }]

# 2) 面板：Grafana → Dashboards → Import → 上传
docs/observability/diy-grafana.json
```

面板内容：延迟（max/p99/mean）、CPU 占比（归因自己在算还是在等）、各数据体积、最胖会话日志 vs 预算、
RPC p95 按方法、同步重活 p95 按 op、RSS/库体积、卡顿次数（self / starved）。

### 想「嵌进自己的界面」时的选项（2026-12 调研）

| 方案 | 形态 | 适配我们的地方 | 代价 |
|---|---|---|---|
| **Grafana iframe / kiosk** | 外部服务，`?kiosk&panelId=N` 嵌 | 零开发，PromQL 原生 | 要多跑一个 Grafana；主题与 app 不一致 |
| **Perses**（CNCF，Apache-2.0） | React 组件库，Prometheus 原生面板 | 可真嵌进 app，面板可复用 | 项目较新，生态与文档不如 Grafana |
| **@grafana/scenes** | React 库，Grafana 官方自建面板的底座 | 用 Grafana 的查询/面板能力自拼页面 | 依赖重（data/ui 包一大坨），升级跟 Grafana 节奏 |
| **uPlot**（Grafana 同款时序内核） | ~40KB 图表库 | 配现有 shadcn/Tailwind 布局，最轻 | 布局、图例、交互要自己写 |
| **Tremor**（Tailwind 系组件） | 现成 KPI/折线/条形组件 | 与我们 Tailwind 栈一致 | 组件是复制式，样式需对齐 docs/standards/design.md |
| **shadcn charts（Recharts）** | 现有栈里的 charts | 生态一致、代码少 | 数据点多了会卡（时序慎用） |

**建议**：先 Grafana 外部看（零开发）；只有当「健康面板必须出现在 app 里」时才考虑
**uPlot + shadcn 布局**（最轻、可控），或 **Perses**（要完整面板能力时）。不建议把 `@grafana/scenes` 引进业务进程。

## 预算（`server/health.ts` 的 `DATA_BUDGETS`，一处定义）

| 数据 | 预算 | 超了会怎样 |
|---|---|---|
| 单个会话日志 | 16MB | `commit()` 整份重写，轮末卡顿随体积线性涨 |
| `sessions/` | 128MB | 启动/打开会话都要读它 |
| `log/trace/` | 64MB | 按天轮转，留 5 份 |
| `log/request/` | 512MB | 含完整 prompt，另有保留期 |
| `log/profile/` | 256MB | 一份 CPU profile 几十 MB，无上限时堆到几百 MB |
| 观测类合计 | 2GB | 先看哪类最大；`backup/` `migration/` 是一次性死数据 |

超预算只 **warn**（启动行 + `/api/health` + 指标），不自动删 —— 删数据要人拍板。

## 阈值与告警（外部判定，app 不自报）

| 条件 | 建议动作 |
|---|---|
| `diy_event_loop_lag_max > 0.5` 持续 1 分钟 | 看 `/api/health` 的 `slowest` 与 `data` |
| `increase(diy_event_loop_stalls_total[10m]) > 3` | 同上；`verdict=self` 说明是本进程在算 |
| `diy_journal_largest_file_bytes > 16MB` | 归档历史 / 查是不是又有什么写进了会话日志 |
| `diy_data_total_bytes > 2GB` | 先看 `kind` 哪类最大 |
| `diy_rss_bytes > 2GB` | 多半是「整份读进内存」的路径 |
