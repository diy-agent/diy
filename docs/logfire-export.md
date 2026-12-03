# diy2 → Logfire（OTLP 外送）怎么开

> 状态：**草稿**（只活在分支 `57-logfire-diy2`，合并进 main 才算定稿）
> 出处：2026-12-01 会话，实测对象 = 本 worktree 的 `57-logfire-diy2` 分支 + Logfire `chen56/starter-project`（us 区）

## 1. 结论先说

- **Logfire 就是标准 OTLP 后端**：`<base>/v1/{traces,logs,metrics}` + 一个 `Authorization: <write token>` 头。
  它自己的 SDK 只是「省事的属性生产器」，不是必须 —— 任何 OTel exporter 指过去都行。
- **diy2 本来就是正规 OTel 装配**（`apps/diy2/server/trace.ts` / `log.ts`，业务包只 import `@opentelemetry/api`），
  所以接 Logfire 不引入任何新概念，只补两件事：
  1. **日志的 OTLP 出口**（原来只有本地 jsonl + 终端两条）；
  2. **认证头从哪来**（原来 `trace.ts` 的 exporter 不带任何头）—— 见 §3。
- trace 侧**零代码**：给了 endpoint 就自动多一条出口，本地文件照写，两条互不影响。

## 2. 怎么开（三步）

```bash
# ① 端点（标准 OTel 变量；给了它 = trace 与 log 都开外部出口）
export OTEL_EXPORTER_OTLP_ENDPOINT=https://logfire-us.pydantic.dev
export OTEL_SERVICE_NAME=diy2          # 不设的话 trace 缺省就是 diy2，日志现在同口径

# ② 凭证：写进数据根（不进仓、不进 shell history、不进 argv）
#    <home>/logfire.json  →  {"token": "<Logfire write token>"}

# ③ 正常起（dev / prod 入口都行）
./sha.sh dev          # 或 node build/prod/server/index.mjs
```

启动行会自己说清楚有没有推出去、头从哪来：

```
[diy2:dev] 调用链外送已开  otlp=https://logfire-us.pydantic.dev/v1/traces auth=home
[diy2:dev] 应用日志外送已开  otlp=https://logfire-us.pydantic.dev/v1/logs auth=home
```

`auth` 的取值：`home`（读了 `<home>/logfire.json`）/ `env`（给了 `OTEL_EXPORTER_OTLP_HEADERS`）/
`none`（没认证，通常指自建 collector）/ `invalid`（头没解析出键值 —— 启动行会 warn，别放过）。

## 3. 凭证与端点的裁决（`apps/diy2/server/otlp.ts`）

trace 与 log **共用同一个来源裁决**，免得出现「trace 进了、log 401」：

| 项 | 来源 | 说明 |
|---|---|---|
| endpoint | `OTEL_EXPORTER_OTLP_ENDPOINT` | 可被 `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` / `_LOGS_ENDPOINT` 单独覆盖（OTel 规范）；自动补 `/v1/<signal>`、去尾斜杠 |
| 认证头（高→低） | ① `OTEL_EXPORTER_OTLP_HEADERS`（`k=v,k2=v2`） | CI / 临时实验用 |
| | ② `<home>/logfire.json` 的 `token` | 长期实例用，与 `model.yaml` / `diy2.db` 同根 |
| | ③ 都没有 ⇒ 不带头 | 自建 collector 通常不需要 |

安全口径：token 只落在数据根里（`run/`、`~/.diy2` 都在 gitignore 内），**不进仓、不进 argv（`ps` 看不见）**、
不打日志（启动行只说 `auth=home`，不说值）。要换 token 就改那个文件，改完重启实例。

## 4. 出口清单

| 信号 | 位置 | URL | 开关 |
|---|---|---|---|
| trace | `apps/diy2/server/trace.ts` | `${endpoint}/v1/traces` | 给了 endpoint 就开；`DIY2_TRACES=0` 全关 |
| log | `apps/diy2/server/log.ts` | `${endpoint}/v1/logs` | 同上（日志本地落盘永远在，外部只是**多**一条） |

两条出口都带同一批 resource 属性（`service.name` / `service.version` / `service.instance.id` / `diy2.home`），
所以在 Logfire 上是**同一个服务**，日志与链路能串起来；没有它们会按 `unknown_service` 分成两个。

## 5. 验证口径（查得到才算接上）

```bash
logfire --region us --org chen56 --no-input --output json mcp query run \
  "SELECT kind, count(*) AS n, max(start_timestamp) AS latest
   FROM records WHERE service_name = 'diy2'
     AND start_timestamp > now() - interval '15 minutes'
   GROUP BY kind" --project starter-project
```

- 期望：`kind='log'` 有行（进程启动的 boot 行就够）、`kind='span'` 在跑过一轮对话后有行。
- 时间戳必须是**本次启动**的（`now() - 15 minutes` 窗口内），否则是旧数据在充数。

## 6. 边界与已知限制

- **这块归 room 34「日志&otel&trace」那条线**（`34-otel-p0` / `34-otel-p2`，均已合入 main）。
  本次只加「外部出口 + 凭证裁决」，没有动采样、埋点分层、span 树设计。
- **采样**：lab/dev 全采，production 10% 头采样（`OTEL_TRACES_SAMPLER_ARG` 可覆盖）——
  接外部后端后如果在意量，先调这个，别改代码。
- **内容不上行**：span 属性走 `pkgs.ts/core/log` 的 `sanitize.ts` 口径；prompt / 工具结果默认不上送。
  想看 LLM 面板（`gen_ai.*` 那套）需要另行按约定打属性，与本次改动无关。
- **凭证文件缺失时不会报错**，只是 `auth=none` → 外部后端返回 401（exporter 里刷错误，进程照跑）。
  看启动行的 `auth=` 是最快的判据。

## 7. 实测记录（2026-12-01）

- dev 入口 + `run/diy2/lab`：启动后 Logfire 上 9 条 `service_name=diy2` 的 log（含两条「外送已开」）。
- 同一装配层推一条 `diy2.turn` span：`trace_id=bcf64f119975a41a8990bb5881f04d22` 入库。
- 纯 Node exporter（不装 logfire 包）探针：`service_name=diy2-otlp-probe` 也入库 —— 证明协议层无绑定。
