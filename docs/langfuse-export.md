# diy2 → Langfuse（OTLP 外送）怎么开

> 状态：**候选**（结论与代码已核对并跑过；真机接 Cloud 的那一步等凭证）
> 出处：2026-12-09 会话。用户原话：「看到了 jaeger 比较简陋，麻烦接入 Langfuse」。
> 同类文档：`docs/logfire-export.md`（Logfire 是另一条 OTLP 出口，两者机制相同）。

## 1. 结论先说

**diy2 侧零代码改动。** Langfuse 就是一个标准 OTLP 后端，diy2 本来就是正规 OTel 装配
（`apps/diy2/server/trace.ts`，业务包只 import `@opentelemetry/api`），所以「换后端」
只是换两个环境变量：

| 变量 | 值 |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `https://cloud.langfuse.com/api/public/otel`（EU）—— 美区是 `https://us.cloud.langfuse.com/api/public/otel` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `Authorization=Basic <base64(publicKey:secretKey)>,x-langfuse-ingestion-version=4` |

本机实测：`signalEndpointOf` 把 base 拼成 `<base>/v1/traces`（正确），
`parseHeaderString` 能正确解析 `Authorization=Basic xxx` 这种**值里带空格**的写法（不会截断）。

## 2. 怎么开

```bash
# ① 把 pk:sk 变成 Basic 头（base64；Langfuse 要的就是这个）
AUTH=$(printf '%s:%s' "$LANGFUSE_PUBLIC_KEY" "$LANGFUSE_SECRET_KEY" | base64)

# ② 两个变量（EU 区；美区把域名换成 us.cloud.langfuse.com）
export OTEL_EXPORTER_OTLP_ENDPOINT=https://cloud.langfuse.com/api/public/otel
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic ${AUTH},x-langfuse-ingestion-version=4"
export OTEL_SERVICE_NAME=diy2-lab      # 不设就是 diy2；多 worktree 时建议区分

# ③ 正常起（lab / prod 入口都行）
./sha.sh lab --app diy2
# 或手工起时显式带（`./sha.sh lab` 不会吃掉外层 shell 里这两条 —— 见 §5）
```

启动行会自己说清楚：

```
调用链已开  { dir: …, otlp: "https://cloud.langfuse.com/api/public/otel/v1/traces", auth: "env", content: "on (≤4000 字/条)" }
```

- `otlp` 是**算出来的完整地址**（base + `/v1/traces`），不是原样的 base —— 直接贴浏览器也能看出对不对
- `auth: "env"` = 头来自 `OTEL_EXPORTER_OTLP_HEADERS`；`"home"` = 来自 `<home>/logfire.json`；`"none"` = 没认证头（自建 collector 常见）

## 3. Langfuse 认哪些属性（核过的）

官方文档（2026-12-09 抓取）：Langfuse **默认只保留「LLM 相关的 span」** ——
Langfuse SDK 的 span、**带 `gen_ai.*` 属性的 span**、以及已知 LLM instrumentor 的 span。

这条如果不满足，症状是「trace 到了，但瀑布图里只剩一半」。本仓库实测核对过：

| span | 核对前 | 现在 |
|---|---|---|
| `diy2.turn` | 有 `gen_ai.operation.name=invoke_agent` / `agent.name` / `conversation.id` | 同 |
| `diy2.llm.request` | 有 `gen_ai.operation.name=chat` / `request.model` / `usage.*` / `input.messages` / `system_instructions` / `response.finish_reasons` | 同 |
| `diy2.tool.<名>` | 有 `gen_ai.operation.name=execute_tool` / `tool.name` / `tool.call.id` | 同 |
| `diy2.step` | **一个 `gen_ai.*` 都没有** ⇒ 会被过滤掉 | 有 `gen_ai.conversation.id` / `agent.id` |
| `diy2.compact` | 同上 | 同 |
| `diy2.rpc` | 同上 | 同 |

**修法**：`tracing.ts` 把「会话身份」从 turn span 传播到**每一条**子 span
（`gen_ai.conversation.id` + `session.id` + `langfuse.session.id` + `gen_ai.agent.id`）。
一举解决两件事：Langfuse 的 sessionId（要它在**每条** span 上才能按会话过滤聚合），
以及上面那条「没有 gen_ai 属性就被过滤」。

**会话线为什么用房间 id 而不是 turnId**：`gen_ai.conversation` 是**跨多轮**的那条线；
用 turnId 会让每轮变成一个「新会话」，聚合视图就散了（`tracing.ts` 的 `attributesOf` 同理）。

## 4. 怎么验（三层，从便宜到贵）

```bash
# ① 配置对不对：一条命令看算出来的地址与认证头来源
diy2 traces status
#   { otlp: "https://…/v1/traces", auth: "env", pending: 0, … }

# ② 出本机不丢：断网时批次留在 spool，恢复后自动补
ls <home>/log/trace/spool/            # 断网期间的批次
diy2 traces replay                    # 手动补（启动时也会自动补一次）

# ③ 到了没到：Langfuse 后台 Traces 页按 sessionId 过滤
#    会话 id = 房间 id（`gen_ai.conversation.id`），把它贴进筛选框
```

**隐私口径**（与 `docs/observability-privacy.md` 同一份）：出本机前所有绝对路径会被削成
`<abs>/<末段>`（`apps/diy2/server/redact.ts`），所以 Langfuse 上看到的 `diy2.home` 是
`<abs>/lab`，不会是真机路径。

## 5. 两个已经修掉的坑（都实测踩过）

1. **dev 启动器会把你的后端选择静默盖掉**：`launchEnv` 原先无条件删掉继承来的 `OTEL_*`，
   再塞本机 Jaeger 的地址 —— 于是「`LANGFUSE_*` 都配好了、Langfuse 上永远没数据」。
   现在按「数据要不要离开本机」分：本机地址（`127.0.0.1` 等）照旧清掉，非本机地址
   **整套保留**（端点 + 认证头 + 服务名一起搬；只搬端点 = 401，只搬端点不搬服务名 =
   云后台分不清哪个 worktree）。见 `~/git/diy/dev` 的 `e382d99`。
2. **`OTEL_EXPORTER_OTLP_HEADERS` 曾经不在清理清单里**：那等于「清掉端点、留着
   `Authorization`」—— 把云端凭证发给本机 Jaeger，是这类配置漂移里最难被发现的一种。
   现在两个 HEADERS 与端点同进同出。

## 6. 与 Jaeger / Logfire 的关系

三条出口**互不排斥**：

| 出口 | 开法 | 用途 |
|---|---|---|
| 本地文件（`<home>/log/trace/*.jsonl`） | 缺省就开，`DIY2_TRACES=0` 才关 | 自包含、`grep` 用、离线可补 |
| Jaeger（本机 UI） | dev 启动器自动拉起；手工起给 `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` | 瀑布图、按 trace_id 检索 |
| Langfuse / Logfire（云） | 上面 §2 | 会话聚合、花费、跨天对比、团队共享 |

**同时指两个云后端**：OTel 的单个 exporter 只能配一个 endpoint。要同时推，要么中间放一个
Collector，要么起两个实例。diy2 不做「多出口编排」—— 那是 collector 的活。
