# OTel 调用链（traces）：diy2 埋点 × dev 采集

> 状态：候选（调查结论 + 设计草案；代码未动，P0 落地前不改口径）
> 出处：本轮会话（2026-11-30），版本矩阵为 npm view / tarball 实读

2026-11-30。前置：`2026-11-28-observability-metrics-export.md`（metrics 侧已落地 P0/P1）。
本文只解决 **traces**：一次请求 / 一轮对话里，时间到底花在哪一环，以及 dev 怎么把它收上来。

## 1. 结论先说

- **diy2 已经有 logs，缺 traces**：`@opentelemetry/sdk-logs` 在跑（`server/log.ts`），
  `FileLogEntry` 也留了 `trace_id` / `span_id` 字段 —— 但**没有 tracer**，所以永远是空的。
  补上 trace SDK 之后，**每一条日志自动带 trace_id**，logs ↔ traces 天然串起来（判据见 §5）。
- **埋点分层沿用 ##482 的裁决**：业务包只 `import { trace } from '@opentelemetry/api'`；
  `sdk-trace` 只在装配层（`server/index.ts` / `server/dev.ts`）import。
- **span 树按「一轮对话」为根**（`diy2.turn`），子节点 = step → LLM 请求 / 工具执行 / 压缩 / DB / RPC。
  这条树能回答「这一轮 30 秒里，模型 22 秒、工具 6 秒、压缩 2 秒」——metrics 和日志都回答不了。
- **dev 侧照 VictoriaMetrics 的模式再来一套**：`TracesManager`（pinned 单二进制 + 生命周期 +
  自愈 + status.json），选 **Jaeger v2**（单文件、自带 UI、原生 OTLP 接收），不引 Tempo/Grafana。
- **dev 注入 OTLP endpoint**：`launchEnv` 里加 `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_SERVICE_NAME`，
  diy2 只认标准 OTel 环境变量（不新增 `DIY2_*`，理由见 §7.2）。
- **采样**：lab/dev 100%（`AlwaysOnSampler`），生产 10%（`ParentBasedSampler` + `TraceIdRatioBasedSampler`），
  出错的 trace 不受采样影响（`AlwaysRecordSampler` 包一层，见 §8）。

## 2. 现状盘点

### 2.1 diy2 已有什么

| 能力 | 位置 | 说明 |
|---|---|---|
| OTel Logs（文件 + 终端） | `apps/diy2/server/log.ts` | jsonl 落 `<home>/log/app/YYYY-MM-DD.log`；`FileLogEntry` 已含 `trace_id` / `span_id`（`pkgs.ts/core/log/src/file-exporter.ts` 的 `validSpanContext`） |
| Prometheus 文本 `/metrics` | `apps/diy2/server/prom-metrics.ts` | 事件循环 lag / cpuRatio / blocked、load、RSS、进程 CPU；**手写**，未走 OTel Metrics SDK |
| RPC 耗时 histogram | `apps/diy2/server/metrics-registry.ts` | `wrapHandlers` 包 unary handler，`diy2_rpc_server_duration_seconds` |
| 事件循环卡顿 + 同步重活打点 | `apps/diy2/server/loop-lag.ts` | `timed()` / `timedAsync()`，>100ms 落一行日志；`/api/metrics` 快照 |
| 卡顿期 CPU profile | `apps/diy2/server/profile-watch.ts` | 低采样 Inspector profiler，卡顿过才落 `<home>/log/profile/*.cpuprofile` |
| LLM 四时刻 | `pkgs.ts/agent/entity-runtime/src/agent.ts`（`timingSink`） | `headersMs` / `firstChunkMs` / `totalMs` / `bytes`，已落日志 |
| 工具执行耗时 | ai SDK `onToolExecutionStart` / `onToolExecutionEnd`（`toolExecutionMs`） | **没接线**，目前只在 UI 上看到结果 |
| 压缩耗时 | `apps/diy2/server/app.ts`（`logCompact`） | 日志里一行 `durationMs=…` |

### 2.2 dev 已有什么

| 能力 | 位置 | 说明 |
|---|---|---|
| VictoriaMetrics 本机指标库 | `_diy/pkgs/dev-core/src/metrics.ts` | pinned v1.157.0、自动下载 + checksum、启动即拉、崩溃自愈（1s→60s 退避）、`file_sd` 抓取目标、vmui、预定义 dashboard |
| 抓取目标同步 | 同上 `syncTargets()` | 只抓注册表里存在、且探测到 `/metrics` 的 127.0.0.1 实例；探测成功过永久保留 |
| 命令行 | `_diy/sha.sh metrics …` | `status / targets / open / query / url` |
| 监控页 | `_diy/pkgs/dev-page/src/page.ts` | 停止 / 重启 / vmui / 日志 / 数据目录 / 目标 / agent 配置 |

### 2.3 缺什么

1. **diy2 没有 trace SDK**：`@opentelemetry/sdk-trace*`、`exporter-trace-otlp-*` 一个都没装
   （`node_modules/@opentelemetry/` 只有 `api` / `api-logs` / `core` / `resources` / `sdk-logs` / `semantic-conventions`）。
2. **没有 tracer 就没有 trace_id**：`FileLogEntry.trace_id` 永远是 `undefined`，日志和"哪一次执行"对不上。
3. **dev 没有 trace 后端**：只剩 Prometheus pull（metrics），没有 OTLP 接收端。
4. **`diy2 web` 起的 prod 实例没有观测出口**：`/metrics` 只在 dev 快照里被抓；trace 需要 push。

## 3. 版本矩阵（实测，2026-11-30）

这台机器上 `npm view` 的实测结果，按「必须同一 minor」的判据整理。

| 包 | 实测 dist-tags | 依赖的 `@opentelemetry/core` | 结论 |
|---|---|---|---|
| `@opentelemetry/api` | `1.10.0` | —（peer，全生态共用） | 保持 |
| `@opentelemetry/api-logs` | latest `0.223.0`（已装） | — | 保持 |
| `@opentelemetry/sdk-logs` | latest `3.1.1`；已装 `3.0.0` | `3.0.0`（已装）→ 3.1.1 时 `3.1.1` | 升到 `3.1.1` 对齐 |
| `@opentelemetry/sdk-trace-node` | latest `2.12.0` / latest-2 `2.12.1` | **`2.12.x`** | ❌ **不能用**：会装第二份 core |
| `@opentelemetry/sdk-trace` | latest `3.1.1` | `3.1.1` | ✅ 用这个（3.x 新包名，Node 侧能力已并入） |
| `@opentelemetry/exporter-trace-otlp-http` | latest `0.301.2` | 依赖 `sdk-trace@3.1.1` | ✅ 配套 |
| `@opentelemetry/context-async-hooks` | latest `3.1.1` | `3.1.1` | ✅ **必装**（§3 坑 3：不给它，`await` 后 span 就丢） |
| `@opentelemetry/sdk-node` | latest `0.301.2` | 全家桶 `3.1.1` | 可选（一次装全，但依赖面积大） |
| `ai`（AI SDK） | 已装 `7.0.173` | — | 要升到 `7.0.185` 才对得上 `@ai-sdk/otel` 的 peer |
| `@ai-sdk/otel` | latest `1.0.185` | peer `ai@7.0.185`、`@opentelemetry/api@1.9.1` | ✅ 官方集成，`registerTelemetry(new OpenTelemetry())` 一行接上 |

**坑（写死在文档里，别再踩）**：
- `sdk-trace-node` 的 **2.x 与 `sdk-logs@3.x` 是两条线**。直接 `npm i @opentelemetry/sdk-trace-node`
  会得到 2.12.x，与已装的 `core@3.0.0` 并存 → `npm ls @opentelemetry/core` 出现两份，
  `logs.setGlobalLoggerProvider()` 和 `trace.setGlobalTracerProvider()` 可能落在**不同的 core 实例**上，
  span context 传不进日志（现象是"trace 有了，但日志里 trace_id 还是空"，极难查）。
- 正确组合（全部 3.x 线）：
  ```json
  "@opentelemetry/sdk-trace": "^3.1.1",
  "@opentelemetry/context-async-hooks": "^3.1.1",
  "@opentelemetry/exporter-trace-otlp-http": "^0.301.2",
  "@opentelemetry/sdk-logs": "^3.1.1",
  "@opentelemetry/resources": "^3.1.1"
  ```
  验收命令：`npm ls @opentelemetry/core` 只允许**一份**。
- **`sdk-trace@3.x` 的默认 ContextManager 是 `StackContextManager`（只跟同步调用栈，不跟 async/await）**
  ——这是实测读源码确认的（`package/dist/TracerProvider.mjs` 不装 context manager，
  `index.mjs` 只导出 `StackContextManager` 类，默认由 `@opentelemetry/api` 的 noop 接管）。
  Node 服务 `await` 满天飞：不显式换成 `AsyncLocalStorageContextManager`，
  span 在第一个 `await` 之后就断了，**日志里的 trace_id 时有时无**（比完全没有更难查）。
  装配层必须：
  ```ts
  import { context } from '@opentelemetry/api';
  import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  ```
  这一句要**跟 TracerProvider 一起**放在 `installTracing()` 里，别散在别处。
- `@ai-sdk/otel` 的 peer 是 `ai@7.0.185`，仓库现在是 `7.0.173`。要么升 `ai`，要么先不用它、
  自己在 `timingSink` / `onToolExecutionEnd` 里手开 span（§4.2 给了两条路）。

## 4. 架构

### 4.1 分层（沿用 ##482）

```text
业务 / 运行时（pkgs.ts/**）
   └─ import { trace } from '@opentelemetry/api'      ← 只拿接口，无 SDK
        const tracer = trace.getTracer('diy2:turn')
        tracer.startActiveSpan('diy2.step', …)

装配层（apps/diy2/server/trace.ts，唯一 import SDK 的地方）
   ├─ TracerProvider（resource: service.name / instance / home / launch / env）
   ├─ BatchSpanProcessor → OTLPTraceExporter（读 OTEL_EXPORTER_OTLP_ENDPOINT）
   └─ 采样器（§8）
```

判据（可 grep）：`pkgs.ts/*/src` 里不出现 `@opentelemetry/sdk-trace` / `exporter-trace-otlp`。

### 4.2 span 树（根 = 一轮对话）

```text
diy2.turn               turnId / botId / roomId / modelKey      session.runTurn
├─ diy2.compact         压缩（before/after msgs、dropped、durationMs）
├─ diy2.step            stepNumber / modelKey                   agent.ts streamText
│  ├─ diy2.llm.request  headersMs / firstChunkMs / totalMs / bytes / status
│  └─ diy2.tool.<name>  toolName / callId / toolExecutionMs / ok
├─ diy2.db.<op>         db.table / rows / hitCache              （P2，热点查询先接）
└─ diy2.rpc.<method>    只有「由这轮触发的 RPC」才挂在 turn 下（否则是独立根 span）

diy2.rpc.<method>       RPC 入口的独立根（与 turn 并行的那类，如 UI 直接调 rooms.list）
diy2.http.<route>       HTTP 入口的独立根（/api/info / /metrics 等）
```

**为什么以 turn 为根**：用户感知的"慢"从来不是单个 SQL 慢，而是「发一句话，30 秒才有回音」。
metrics 只能告诉你 p99 是 30 秒，日志只能告诉你每一步各打了什么；只有 span 树能回答
「这 30 秒里，模型排队 18 秒、工具 6 秒、压缩 4 秒」。

**两条实现路径**（P0 二选一，推荐 A）：

- **A. 用 `@ai-sdk/otel`（推荐）**：`registerTelemetry(new OpenTelemetry())` 之后，
  AI SDK 自己产 `streamText` / `step` / `languageModelCall` / `executeTool` 的 span，
  命名与属性按 GenAI semconv。我们只需在 `runTurn` 外套根 span，并把
  `functionId` / `recordInputs: false`（**不记用户消息内容**）配好。
- **B. 手开**：在 `session.runTurn`、`agent.ts` 的 `timingSink`、`onStepFinish`、
  `onToolExecutionStart/End` 里 `tracer.startActiveSpan`。优点：完全可控、不依赖 `ai` 升级；
  缺点：step / LLM 两级要自己对齐父子关系，容易漏。

### 4.3 日志 ↔ trace（关键收益）

`server/log.ts` 的 `TerminalLogRecordExporter` 和 `FileLogRecordExporter` 都走 OTel Logs，
一旦 `trace.setGlobalTracerProvider()` 装好，每条日志记录自动带 `spanContext` →
jsonl 里出现 `"trace_id":"…","span_id":"…"`。
**于是 `grep <trace_id> log/app/*.log` 就能把一次执行里所有日志捞出来** —— 这是当前最缺的排查动作
（现在只能按时间窗猜）。

## 5. dev 侧配合（TracesManager）

照 `MetricsManager` 的骨架做，不重造：

| 维度 | VictoriaMetrics（已有） | Jaeger v2（新增） |
|---|---|---|
| 二进制 | pinned `v1.157.0`，GitHub release 下载 + checksum | pinned `v2.23.0`，同一套下载/校验/缓存 |
| 生命周期 | spawn / 优雅停 / pid+port / 日志 / 数据目录 | 同 |
| 自愈 | 崩溃重启（1s→60s 退避，5 次上限） | 同 |
| 数据 | `build/metrics/data`（retention 3d） | `build/traces/data`（内存/本地 badger，retention 1h） |
| UI | vmui（8428） | Jaeger UI（16686） |
| 接口 | `GET /metrics`（pull） | OTLP `4317`（gRPC）/ `4318`（HTTP）（push） |
| 目标管理 | `syncTargets` 探测 `/metrics` | **不需要**：实例自己 push，无 targets |
| 命令 | `./sha.sh metrics status/open/query` | `./sha.sh traces status/open` |

**为什么选 Jaeger v2**（实测 release 资产 `jaeger-2.23.0-darwin-amd64.tar.gz` 存在）：
- 单二进制自带 UI + OTLP 接收，`./jaeger --config=…` 一条命令起，不需要 Grafana。
- Tempo 3.1.1 也有 darwin 资产，但 **UI 依赖 Grafana**（另起一个进程 + 一套配置），对"本机 dev 工具"过重。
- OTel Collector 只有接收/转发、没有 UI，还得再配一个后端。

**dev 注入**（`pkgs/dev-core/src/actions.ts` 的 `launchEnv`）：

```ts
// 只在 TracesManager 活着时注入；没起就不设，实例行为与今天完全一致
if (otelEndpoint !== undefined) {
  env['OTEL_EXPORTER_OTLP_ENDPOINT'] = otelEndpoint;        // http://127.0.0.1:4318
  env['OTEL_SERVICE_NAME'] = `diy2-${launch.id}`;            // 按 launch 分，vmui/Jaeger 里好筛
  env['OTEL_RESOURCE_ATTRIBUTES'] = `diy2.worktree=${repoRoot},diy2.launch=${launch.id}`;
}
```

diy2 侧只认**标准 OTel 环境变量**：它们是"往哪送"，不是"应用怎么跑"（与 `DIY_LOG_LEVEL` 同类），
不违反 `server/config.ts` 的「argv 是唯一输入面」——那条规矩针对的是数据根 / 端口 / 模式。

## 6. 采样与开销

| 场景 | 采样器 | 理由 |
|---|---|---|
| lab / dev | `AlwaysOnSampler` | 本地流量小，全留才能对比 before/after |
| prod | `ParentBasedSampler(TraceIdRatioBasedSampler(0.1))` | 10% 够看分布；根 span 决定，子 span 跟随 |
| 出错必留 | 外层 `AlwaysRecordSampler` | 失败样本比成功样本值钱 10 倍（##482 的同一逻辑） |

- span 属性**禁止**：消息内容、`roomId`/`botId` 以外的高基数 id、原始 SQL、URL 原始 path。
  允许：`turnId`（trace 内唯一，用于和日志对齐）、`modelKey`、`toolName`、`rows`、`status`。
- `recordInputs: false` / `recordOutputs: false`（`@ai-sdk/otel` 的默认是**开**的，必须显式关）。
- 批量导出：`BatchSpanProcessor`（队列 512、5s 导出）。**导出失败只丢 span，不重试到阻塞业务**
  （`onError` 写 stderr 一行，与日志 exporter 同款）。
- 预期开销：本地实测目标 < 2% CPU（`@ai-sdk/otel` + 100% 采样）；用 `DIY2_TRACES=0` 一键关。

## 7. 配置

### 7.1 环境变量（diy2 读）

| 变量 | 缺省 | 说明 |
|---|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | 空 | 设了才启用 trace 导出；空 = 不装 TracerProvider（与今天完全一致） |
| `OTEL_SERVICE_NAME` | `diy2` | dev 会覆盖成 `diy2-<launch>` |
| `OTEL_TRACES_SAMPLER_ARG` | `1.0` | 采样率覆盖（0~1），生产缺省 0.1 |
| `DIY2_TRACES` | `auto` | `auto` = 看 endpoint；`0` = 强制关；`1` = 强制开（调试用 `ConsoleSpanExporter`） |

### 7.2 为什么不用 `DIY2_*`

`bin/diy2` 会**清掉**所有 `DIY2_*` 继承变量（防外层 shell 漏出来的配置）。trace 的导出目标是
"这次观测往哪送"，与 `DIY_LOG_LEVEL` 同类，且 OTel 生态的标准变量名（Collector / Jaeger /
所有 SDK 都认）能让 dev / CI / 远程共用一套配置。新增 `DIY2_TRACES` 只作开关，不当端点。

## 8. 落地顺序

### P0（半天，先能看见一条 trace）

1. 装依赖（§3 的正确组合），升 `sdk-logs` 到 `3.1.1`，`npm ls @opentelemetry/core` 确认一份。
2. 写 `apps/diy2/server/trace.ts`（装配层，~80 行）：读 env、装 TracerProvider + BatchSpanProcessor +
   OTLPTraceExporter、`shutdown()` 时 flush。
3. `server/index.ts` / `server/dev.ts` 在各一次：`installTracing(...)` 放在 `installAppLog` 之后。
4. `session.runTurn` 外套 `diy2.turn` 根 span（`turnId` / `botId` / `modelKey`）。
5. 验收：`OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 ./sha.sh lab`，Jaeger UI 里看到
   `diy2.turn`，且 `grep <trace_id> log/app/<day>.log` 能捞到同一轮的日志行。

### P1（1 天，dev 侧闭环）

1. `_diy/pkgs/dev-core/src/traces.ts`：照 `metrics.ts` 写 `TracesManager`（pinned Jaeger v2 + 生命周期 +
   自愈 + `status.json`）。
2. `pkgs/dev-page/src/page.ts`：监控页加一块 trace 状态（跑没跑 / UI 链接 / 端口），
   `launchEnv` 注入 `OTEL_*`。
3. `_diy/sha.sh traces status/open`。
4. 验收：dev 启动 → Jaeger 自动起来 → 点「打开 Traces」→ 看到本机所有 launch 的 span 按
   `service.name` 分组。

### P2（按需）

- `@ai-sdk/otel` 接上（step / LLM / tool 三级全自动），把 `recordInputs/Outputs` 关掉。
- DB span：`db.ts` 的 `prepare()` 包一层，先只接热点（`itemsOf` / `itemsByIds` / `lastItemsOf` / `unreadByRoom`）。
- RPC / HTTP span：`wrapHandlers` 与 `handle()` 入口各加一处（与现有 histogram 共用同一层）。
- 慢 trace 关联 profile：`profile-watch` 落盘时把当前 `trace_id` 写进文件名旁注（`.cpuprofile.json`）。
- 生产导出：若上远程 Collector，`OTEL_EXPORTER_OTLP_ENDPOINT` 指向它即可；采样转 0.01。

## 9. 验收口径（P0）

- `curl 127.0.0.1:16686/api/services` 里出现 `diy2-lab`（服务名带 launch）。
- 发一句话 → Jaeger 里出现一条 `diy2.turn`，且其下至少有 `diy2.step`。
- 同一轮的日志行带 `trace_id`，与 Jaeger 里那条一致（**这是"日志配合调用链"的硬判据**）。
- `DIY2_TRACES=0` 时：不装 TracerProvider，`npm` 无新增监听、日志无 `trace_id`、行为与今天一致。
- `npm ls @opentelemetry/core` 只有一份。

## 10. 已知坑

1. **双 core**（§3）：`sdk-trace-node@2.x` 与 `sdk-logs@3.x` 不是一条线，症状是"有 trace 但日志没 trace_id"。
2. **`@ai-sdk/otel` 默认记录输入输出**：必须 `recordInputs: false, recordOutputs: false`，否则用户消息会进 trace 后端。
3. **`span.end()` 忘了调**：`startActiveSpan` 的 callback 形式会自动 end；手写 `startSpan` 必须 try/finally。
4. **dev 的 `launchEnv` 会剔除 `DIY_*`**：OTel 变量不在此列，但**别**把 endpoint 塞进 `DIY_*`（会被清掉）。
5. **`StackContextManager` ≠ async 上下文**（§3 坑 3）：不装 `context-async-hooks` 时同步代码里的 span 正常、
   `await` 之后全断，且不报错 —— 症状是「span 树只有一层，日志里 trace_id 一半有一半没有」。
6. **Jaeger v2 的默认存储是内存**：`build/traces/data` 里配 badger 才有持久；retention 别超过 1h（本机盘小）。
7. **prod 实例不经过 dev**：`diy2 web` 起的 prod 只读 env，不看 dev 的 TracesManager。生产要 trace
   就得显式给 `OTEL_EXPORTER_OTLP_ENDPOINT`（文档里写清，别让人以为"dev 开了 prod 就有"）。

## 11. 与已有方案的边界

- **metrics**（`2026-11-28-observability-metrics-export.md`）：聚合、低基数、回答"整体健康度"；traces 回答"这一次"。
  两者指标名 / 属性口径不共享，但都从同一层（装配层）导出。
- **`/api/metrics`**：人读 JSON 快照，保持不动。
- **profile-watch**：CPU 热点归因，与 trace 互补（trace 说"哪一步慢"，profile 说"这步里哪行慢"）。
- **日志**：不替代。trace 让日志可追溯，日志给 trace 补细节（参数、错误栈）。
