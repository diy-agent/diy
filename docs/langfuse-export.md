# diy2 → Langfuse（OTLP 外送）怎么开

> 状态：**候选**（结论与代码已核对并跑过；真机接 Cloud 的那一步等凭证）
> 出处：2026-12-09 会话。用户原话：「看到了 jaeger 比较简陋，麻烦接入 Langfuse」。
> 同类文档：Logfire 是另一条 OTLP 出口，两者机制相同（已归档：`~/.diy2/docs-archive/docs/logfire-export.md`）。

## 1. 结论先说

**diy2 侧零代码改动。** Langfuse 就是一个标准 OTLP 后端，diy2 本来就是正规 OTel 装配
（`pkgs.ts/app/diy2-observability/src/trace.ts`，业务包只 import `@opentelemetry/api`），所以「换后端」
只是换两个环境变量：

| 变量 | 值 |
|---|---|
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `https://cloud.langfuse.com/api/public/otel`（EU）—— 美区是 `https://us.cloud.langfuse.com/api/public/otel` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `Authorization=Basic <base64(publicKey:secretKey)>,x-langfuse-ingestion-version=4` |

本机实测：`signalEndpointOf` 把 base 拼成 `<base>/v1/traces`（正确），
`parseHeaderString` 能正确解析 `Authorization=Basic xxx` 这种**值里带空格**的写法（不会截断）。

## 2. 怎么开

### 2.0 最省事：写 `<home>/langfuse.json`（推荐，key 不进 shell history / 聊天记录）

```json
// ~/.diy2/langfuse.json   （chmod 600）
{ "publicKey": "pk-lf-…", "secretKey": "sk-lf-…", "host": "https://jp.cloud.langfuse.com" }
```

填完直接 `diy2 traces probe`。**为什么还要这一档**：环境变量只对「自己 export 过的那棵
进程树」可见 —— 换个 shell、别的终端、一个已经跑着的实例就都没了；而 secret 又不该进
argv / shell history。文件是第三个位置：改一次全局生效（与 `<home>/logfire.json` 同体例）。

三个字段都可以省，缺的从环境变量补；**环境变量优先于文件**（更近的一层）。
文件形状不对 / 缺 key ⇒ 当没配，不抛。

### 2.1 也可以只给 `LANGFUSE_*`（官方那套，不用手拼 base64）

```bash
export LANGFUSE_PUBLIC_KEY=pk-lf-...
export LANGFUSE_SECRET_KEY=sk-lf-...
export LANGFUSE_BASE_URL=https://jp.cloud.langfuse.com   # 区域域名；LANGFUSE_HOST 也认

./sha.sh lab --app diy2        # 起来就直接推，不需要 OTEL_* 变量
```

diy2 会自己算（`pkgs.ts/app/diy2-runtime/src/otlp.ts`）：

- 端点 = `<LANGFUSE_BASE_URL>/api/public/otel` → 再按 OTel 规范拼 `/v1/traces`
- 头 = `Authorization: Basic base64("<publicKey>:<secretKey>")` + `x-langfuse-ingestion-version: 4`

**为什么做成自动推导**：这三个变量是 Langfuse 官方推荐的那套（它自己的 SDK 也读它们），
多数人机器上早就配好了。再要求手拼一个 base64 的 `Authorization`，等于同一件事配两遍，
而且手写极易错（漏 padding / 多空格）—— 错了的症状是 **401 静默刷日志**，不是「没配上」。

**优先级**（`resolveOtlpAuth`）：`OTEL_EXPORTER_OTLP[_<信号>]_HEADERS` > `<home>/logfire.json` >
`LANGFUSE_*` > 无。显式的标准变量永远优先 —— 人写了就是要它生效。
只给一半 key、或给了 key 没给 base，一律**当没配**（半对 credentials 只会换来 401；
猜区域比不推更坏）。

启动行会明说是哪一档：`auth: "langfuse"` / `"env"` / `"home"` / `"none"`。

### 2.2 手工：标准 OTel 变量（想完全自己控制时）

```bash
AUTH=$(printf '%s:%s' "$LANGFUSE_PUBLIC_KEY" "$LANGFUSE_SECRET_KEY" | base64)
export OTEL_EXPORTER_OTLP_ENDPOINT=https://jp.cloud.langfuse.com/api/public/otel
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Basic ${AUTH},x-langfuse-ingestion-version=4"
export OTEL_SERVICE_NAME=diy2-lab      # 不设就是 diy2；多 worktree 时建议区分
./sha.sh lab --app diy2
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

## 3.5 基线自审（2026-12-09 真跑一轮的结果）

按 Langfuse skill 的 `instrumentation.md` 那 7 条逐项核（lab 实例 + 真模型，7 个 span）：

| 基线要求 | 结果 |
|---|---|
| 模型名 | ✓ `gen_ai.request.model` |
| token 用量 | ✓ `gen_ai.usage.input_tokens` / `output_tokens` |
| trace 名可读 | ✓ `diy2.turn` / `diy2.llm.request` / `diy2.tool.bash` |
| span 层次 | ✓ 7 span，最深 2 层（turn → step → llm/tool） |
| observation 类型 | ✓ `gen_ai.operation.name` = `invoke_agent` / `chat` / `execute_tool` |
| 敏感数据掩码 | ✓ 绝对路径已削成 `<abs>/…` |
| **trace input/output** | ✓ `langfuse.trace.input` = 那句话、`langfuse.trace.output` = bot 的回复 |

另外补的（skill 的「beyond baseline」里对得上的）：
- **session_id** ✓（`gen_ai.conversation.id` = 房间 id，每条 span 都有）
- user_id —— **不做**：diy2 是单机个人应用，没有多用户
- tags / feature —— 暂不做（没有多端点之分）

第 7 条（trace input/output）是**这次新增的**：原先 turn span 上完全没有这一对属性，
Langfuse 的 trace 列表里只能看到「有一轮、多久」，看不出「这轮说了什么」。
写的是**人话 + bot 回复**，不写函数参数（skill 明确提醒：那是噪音 + 泄敏）。
受同一个正文开关控（关了就都没有）。

## 4. 怎么验（三层，从便宜到贵）

```bash
# ① 配置对不对：一条命令看算出来的地址与认证头来源
diy2 traces status
#   { otlp: "https://jp.cloud.langfuse.com/api/public/otel/v1/traces", auth: "langfuse", pending: 0, … }

# ② 出本机不丢：断网时批次留在 spool，恢复后自动补
ls <home>/log/trace/spool/            # 断网期间的批次
diy2 traces replay                    # 手动补（启动时也会自动补一次）

# ③ 到了没到：Langfuse 后台 Traces 页按 sessionId 过滤
#    会话 id = 房间 id（`gen_ai.conversation.id`），把它贴进筛选框
```

**隐私口径**（与 `docs/observability-privacy.md` 同一份）：出本机前所有绝对路径会被削成
`<abs>/<末段>`（`pkgs.ts/app/diy2-runtime/src/redact.ts`），所以 Langfuse 上看到的 `diy2.home` 是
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

## 6. 与 Jaeger / Logfire 的关系：**可以同时推**

三条出口互不排斥，而且**外部那几条可以同时开**（2026-12-09 用户裁「改 diy2 支持多出口」）：

| 出口 | 开法 | 走哪条配置 |
|---|---|---|
| 本地文件（`<home>/log/trace/*.jsonl`） | 缺省就开，`DIY2_TRACES=0` 才关 | — |
| Jaeger（本机 UI） | dev 启动器自动拉起；手工起给 `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` | `OTEL_EXPORTER_OTLP_ENDPOINT` |
| Langfuse（云） | §2 | `<home>/langfuse.json` 或 `LANGFUSE_*` |
| Logfire（云） | `<home>/logfire.json` 里**同时**给 `token` 与 `endpoint` | `<home>/logfire.json` |

规则（`pkgs.ts/app/diy2-runtime/src/otlp.ts` 的 `otlpExportsOf`）：

- **配了几个就推几个**，去重按 endpoint（同地址不重复推）
- 每条出口**各自一个队列、各自一个 spool 目录**（`spool/<名字>/`）—— 这是「一个后端挂了
  不能拖累另一个」的关键：共用队列的话，一个后端卡住会把批次积压到所有人的队列里
- `diy2 traces status` 逐条列出（端点 + 认证来源 + **各自的**待补发数）
- `diy2 traces replay` 各补各的；一个后端恢复不会去动别的后端的积压

真机验证过（lab，一个真 Langfuse + 一个故意不可达的端点）：跑一轮后进程没崩，
`spool/langfuse/` 空、`spool/logfire/` 积压 2 批；把后者改成可达地址后 `replay`
补发成功（2 批 / 17491 字节）。

`logfire.json` **只有 token、没有 endpoint** 时不算独立出口 —— 那是老语义
（token 是显式出口的认证头），当独立出口等于凭空多推一个地方。

## 7. 花费为什么不靠 Langfuse 的模型定价

Langfuse 的花费 = 它自己的 model definition × 我们上报的 usage。而 `/api/public/models`
需要 `models:CUD` 权限 —— 用 project key 实测回 **403**（`Access denied. The "models:CUD"
permission is required`）。所以改走官方支持的「埋点直接给」：

- `gen_ai.usage.cost`（总额）
- `langfuse.observation.cost_details`（输入 / 输出 / 合计分项）

价目来自 diy2 自己的目录（`modelRatesOf`，USD / 1M tokens）+ 同一套峰谷倍率 ——
好处是 **Langfuse 上的钱与 diy2 界面上的钱是同一份口径**，不会两个数。
真机实测：`totalCost = 0.00266805`，与 `17648 × 0.15/1e6 + 4 × 0.6/1e6` 对得上。

`diy2.cost.basis` 会标出口径（一次调用 · 输入全价 · 不含 cache 折扣）——
usage 里只有 total input，扣不了 cache 折扣，别把这个数当「精确账」。

## 8. 后端拒收时会发生什么：熔断 + 服务处显示（##110，2026-12-15）

真机发生过一次：Langfuse 配额超限，OTLP 端点回 403 `Ingestion suspended: Usage threshold exceeded`。
没有熔断时：trace 外送每批写 spool → 发失败留着 → 3 小时顶满 200 批，每来一批丢最老一条 + 刷一行日志；
日志外送也一直往后端推。用户看不到「外送早停了」，只看到日志被刷爆。

现在的口径（`pkgs.ts/app/diy2-runtime/src/export-guard.ts`）：

- **永久拒绝**（HTTP 4xx，408 / 429 除外）→ 一次就挂起；**暂态失败**（网络 / 5xx / 超时）→ 连续 3 次挂起。
- 挂起期间：**不发、不写 spool**（永久拒绝的那一批连盘都不留），不再刷日志；只在状态迁移时喊一句。
- **恢复条件**：冷却 10 分钟到点放一次试探 —— 成功即恢复，失败继续挂起（再等一个冷却）。
- **在哪儿看**：设置 → 外部服务 → 「外送出口（监控）」（`diy2.services.list` 的 `exports`）：
  名字 / 信号（traces / logs）/ 端点 / 正常或已挂起 + 原因 + 挂起时刻。
- **重要性**：外送出口属**监控类**（`importance: 'monitor'`）—— 挂起**不通知用户**（提示优先级 N3），
  只在服务处显示。以后接别的外部服务按同一套：先判永久 / 暂态，再按种类决定要不要叫人。
- 挂起前积压的 spool 批次**留着**（升级套餐后 `diy2 traces replay` 可补）；启动时的自动补发按出口子目录走
  （以前扫的是 spool 根目录，多出口后一直没扫到 —— 同批修掉）。
