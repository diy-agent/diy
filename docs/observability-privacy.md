# 观测数据出去之前：脱敏清单（哪些默认出、哪些受开关控、哪些永不出）

> 状态：**候选**（正文是口径；每条判据都能 `rg` 到代码或跑一条命令验证）
> 适用范围：diy2 的**两条观测出口** —— 本地文件（`<home>/log/{trace,app}`）与外部 OTLP。
> 二者纪律**不同**：本地文件是「本机的事」，外部 OTLP 是「出本机的事」。

## 0. 一句话口径

| 档 | 内容 | 出本机（OTLP） | 本地文件 | 内存（本机 HTTP） |
|---|---|---|---|---|
| **A 元数据**（默认出） | id / 模型 / token / 耗时 / 字节数 / 条数 / 指纹 / 工具名 | 出 | 出 | 出 |
| **B 正文**（受开关控） | 提示词与消息正文（`gen_ai.input.messages` / `gen_ai.output.messages`） | **看开关** | 出 | **不进**（超大，压成占位串） |
| **C 绝对路径**（永不出本机） | 真机上的路径（数据根、worktree、工具输出路径、异常栈里的调用点） | **削成 `<abs>`** | 出（全路径留着排障） | 出（全路径，同文件出口） |

**第四列（内存出口）为什么要单列**：`GET /api/traces/recent` 读的是进程内存里最近 500 条 span
（`pkgs.ts/app/diy2-observability/src/span-ring.ts`）。这份数据**不出本机**（内存 → 本机 HTTP → 本机界面），
所以它和「本地文件」同档：保留完整路径，正文因为体量太大被压成 `<省略 N 字节>` 占位串
（压了哪几个键记在 `diy2.attrs.truncated` 里）。

**这条边界必须写在代码里**：谁要把内存出口的数据往外发（做上报、导出、贴给同事），
**必须自己过一遍 `pkgs.ts/app/diy2-runtime/src/redact.ts`** —— 「内存里没人看得见」是这类泄漏最常见的理由。

三档的判据都是「落在哪个字段」，不是「谁的意图」—— 所以每条都能对到代码。

## 1. A 档：元数据（默认出，与开关无关）

**判据**：这些属性在 `gen_ai.input.messages` 缺席时**仍然存在**（`apps/diy2/tests/redact.test.ts`
与 `pkgs.ts/agent/entity-runtime/tests/llm-content-span.test.ts` 各有断言）。

| 属性 | 是什么 | 代码 |
|---|---|---|
| `gen_ai.operation.name` | `invoke_agent` / `chat` / `execute_tool` | `pkgs.ts/agent/entity-runtime/src/tracing.ts`、`agent.ts` |
| `gen_ai.agent.id` / `gen_ai.agent.name` | bot 的 id / 显示名 | `tracing.ts` 的 `attributesOf` |
| `gen_ai.conversation.id` | 房间 id（跨多轮的那条线） | 同上 |
| `gen_ai.request.model` / `gen_ai.provider.name` | 模型与厂商标识 | `agent.ts` 的 `onLanguageModelCallStart` |
| `gen_ai.usage.input_tokens` / `output_tokens` | token 用量 | `agent.ts` 的 `onLanguageModelCallEnd` |
| `gen_ai.response.finish_reasons` | 终止原因（`stop` / `length` / `tool-calls`） | 同上 |
| `gen_ai.tool.name` / `gen_ai.tool.call.id` | 工具名与调用 id | `agent.ts` 的 `onToolExecutionStart` |
| `diy2.turn.id` / `diy2.bot.id` / `diy2.room.id` | 一轮 / bot / 房间 | `tracing.ts` |
| `diy2.request.bytes` / `system_bytes` / `system_chunks` / `system_hash` | 请求构成（三段字节 + 指纹） | `pkgs.ts/agent/entity-runtime/src/llm-content.ts` 的 `requestAttributesOf` |
| `diy2.request.tools_bytes` / `tools_count` / `tool_names` | 工具段 | 同上 |
| `diy2.request.messages_bytes` / `messages_count` | 对话段 | 同上 |
| `diy2.llm.ms` / `ttfb_ms` / `finish_reason` / `input_tokens` / `output_tokens` | 单次请求的四时刻与用量 | `agent.ts` |
| `diy2.llm.reasoning_chars` / `reasoning_bytes` | 思维链**体量**（不含正文） | `agent.ts` |
| `diy2.step.number` / `text_chars` / `tool_calls` | 一步的刻度 | `agent.ts` |
| `diy2.tool.ms` | 工具耗时 | `agent.ts` |
| `diy2.compact.*` | 压缩的丢弃数 / 摘要数 / 结局 | `session.ts` |
| `service.name` / `service.version` / `service.instance.id` / `deployment.environment.name` / `diy2.launch` | 实例身份 | `pkgs.ts/app/diy2-observability/src/trace.ts` 的 `installTracing` |

> `diy2.home` 也在 resource 里，但它**是路径** —— 归 C 档（见 §3）。

## 2. B 档：正文（**本地恒带，外送受开关控**）

2026-12-10 用户裁：**捕获与出本机是两件事，别用一个开关管**。

| | 谁来管 | 现状 |
|---|---|---|
| **本地落盘**（`<home>/log/trace/*.jsonl`、`diy2 traces inspect`、执行视图） | `capturePlanOf()` —— **恒开** | 永远有全文（界面要能逐行 diff） |
| **外送第三方**（OTLP / Langfuse / Logfire） | `contentCapturePlanOf()` —— 三级裁决 | `development`/`test` 开、`production` 关 |

**开关**（只管外送）：标准 semconv 变量 `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`
（`true` / `false`），三级裁决在 `llm-content.ts` 的 `contentCapturePlanOf`：

1. `DIY2_OTEL_CONTENT=1|0` —— 我们自己的强制开关（临时实验 / 排障用）
2. `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true|false` —— 标准开关
3. 都没给 ⇒ `development` / `test` 开、`production` 关

**关着时怎么做到「本地有、出本机没有」**：捕获只做一次（span 属性里带全文），
导出侧按出口分别处理 —— 外部出口外面包了一层 `pkgs.ts/app/diy2-runtime/src/content-policy.ts`，
把 `gen_ai.input.messages` / `gen_ai.output.messages` / `gen_ai.system_instructions` /
`langfuse.observation.*` 剔掉，**元数据（字节数 / 指纹 / 条数 / 工具名）照发**；
本地文件出口拿的是原 span，全文照写。

| 属性 | 外送开关开 | 外送开关关 |
|---|---|---|
| `gen_ai.input.messages` | semconv 形状的输入消息 JSON | **外送里不出现这个键**（本地仍有） |
| `gen_ai.output.messages` | semconv 形状的输出消息 JSON（含 `finish_reason`） | 同上 |
| 上面 A 档那些字节数 | 在 | **仍在** |

**判据**：`rg "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT" pkgs.ts/agent/entity-runtime/src/llm-content.ts`
能命中；`apps/diy2/tests/content-policy.test.ts` 钉住「外送剔正文、本地不动」，
`llm-content-span.test.ts` 钉住「生产环境 span 上照样有正文」。

**本地这份的体积上限**（`pkgs.ts/app/diy2-observability/src/trace.ts` 的 `traceRotateOf`）：
缺省 **10MB × 6 份 × 14 天**（≈60MB），env 可调：
`DIY2_TRACE_MAX_BYTES` / `DIY2_TRACE_MAX_FILES` / `DIY2_TRACE_MAX_DAYS`（0 = 该项不限）。
启动行会打出 `cap: 10MB × 6 份 × 14 天`，不用去猜。

**正文的三个上限**（不是「愿不愿意」，是「会不会瞎」）：

- 每条消息最多 `maxChars`（缺省 4000 字，`DIY2_OTEL_CONTENT_MAX_CHARS` 可覆盖）
- 一次请求正文总字节最多 `maxBytes`（缺省 8 KB，`DIY2_OTEL_CONTENT_MAX_BYTES` 可覆盖）
- 最多 `maxMessages` 条（缺省 60，`DIY2_OTEL_CONTENT_MAX_MESSAGES` 可覆盖）

超了会**明确留痕**（`…(+N chars)` 尾巴），不会静默当成全文。

## 3. C 档：绝对路径（永不出本机）

**判据**：外部 OTLP 收端收到的字节里**不出现真机路径**（`apps/diy2/tests/redact.test.ts` 起本地
收端实测，断言 `not.toContain('/Users/ccc')`）。

**怎么做的**：`pkgs.ts/app/diy2-runtime/src/redact.ts` 包一层 exporter，削成 `<abs>/<最后一段>`：

- `/Users/ccc/.diy2` → `<abs>/.diy2`（末段留着才分辨得出是哪个数据根）
- `/Users/ccc/git/diy/pkgs.ts/core/log/src/file-span-exporter.ts` → `<abs>/file-span-exporter.ts`
- 栈里的 `at fn (/Users/…/x.ts:42:7)` → `at fn (<abs>/x.ts:42:7)`（**行号照旧可读**）

**为什么是 exporter 而不是埋点**：埋点分散在 entity-runtime / session / agent，每处记得削 =
迟早漏一处（且新加埋点不会想起来）。exporter 是所有出口数据的唯一漏斗。

**三处实测到的泄漏点**（都已被这一层覆盖）：

| 泄漏点 | 落在哪 | 为什么容易漏 |
|---|---|---|
| `diy2.home`（resource 属性） | **每一条** span 的 resource | 它长得不像「数据」，像实例身份 |
| `exception.stacktrace` | span 的 **events**（不是 attributes） | `recordException` 把异常放事件里 |
| 日志里的 `exception.stacktrace` | 日志属性 | SDK 在**构造时**就把 Error 摊成属性，改 Error 已晚 |

**本地文件出口不脱敏**：`<home>/log/{trace,app}` 就在本机，全路径留着更好排障。
这是有意的差异，`apps/diy2/tests/redact.test.ts` 的 R5 就是钉这一条（别顺手把本地也削了）。

## 3.5 dev 缺省全开（`DIY_ENV` 由入口交代）

B 档的第三级裁决是「按模式推」：`development` / `test` **缺省开**，`production`（含没设）**缺省关**。
这条能成立的前提是**入口把 `DIY_ENV` 交代下去** —— 2026-12-08 实测发现**没人交代**：
两个入口都写了 `DIY_HOME` / `DIY_MODEL_CONFIG`，唯独漏了 `DIY_ENV`，于是每个 lab 实例都被
当成生产，观测正文**缺省是关的**（与「dev 下不设任何变量就有正文」相反）。

修法：`pkgs.ts/app/diy2-runtime/src/runtime-env.ts` 的 `declareRuntimeEnv`，两个入口共用一处。
判据：`apps/diy2/tests/runtime-env.test.ts` 的 E4 ——「只保留入口会写的那三个变量，`development`
下 `contentCapturePlanOf().enabled === true`」。

`DIY_ENV` 是**覆盖**（不是补缺）：继承来的 `DIY_ENV=production` 会让 lab 实例关掉 dev 专属能力
却自认为在跑开发态 —— 这类偏差最难查，所以数据根与模式都由本进程说话。
`DIY2_OTEL_CONTENT=1` 仍能强制开（生产排障不受模式挡）。

## 4. 永不出本机（不论开关）

- **绝对路径**（§3）
- **凭证**：`<home>/logfire.json` 的 token 只在 `OTLPLogExporter` / `OTLPTraceExporter` 的
  header 里，不进任何属性（`rg "token" pkgs.ts/app/diy2-runtime/src/otlp.ts` 可见它只走 `headers`）。
- **图片 / 文件字节**：落库前就被 `media-scrub.ts` 换成一行说明；span 上只有文件名与类型。

## 5. 怎么自查（一条命令判「现在是什么配置」）

```bash
# 现在这一次运行会不会带正文（development 缺省开、production 缺省关）
grep -rn "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT\|DIY2_OTEL_CONTENT" \
     pkgs.ts/agent/entity-runtime/src/llm-content.ts

# 出本机的数据里还有没有真机路径（跑一遍测试最省事）
cd apps/diy2 && npx vitest run tests/redact.test.ts

# 本地落盘的 trace 里正文在不在（本地不脱敏，能直接看到全文）
rg '"gen_ai.input.messages"' ~/.diy2/log/trace/$(date +%F).jsonl | head -1
```

## 5.5 离线不丢（与脱敏的交界）

开了外部出口时，**发不出去的批次不会丢**（`pkgs.ts/app/diy2-storage/src/spool.ts`）：

- 每次 export 先把**真实的 OTLP 请求体**写到 `<home>/log/trace/spool/`，下游报成功就删、报失败就留；
- 实例启动时自动补一次；也可以手动 `diy2 traces replay`（不必重启）；
- `diy2 traces status` 看「推不推 / 推到哪 / 盘上还欠多少批」。

**装配顺序是隐私边界**：`redact(spool(send))` —— redact 在外。反过来（spool 在外）spool 拿到的
是**原始** span，盘上就会留一份未脱敏的正文，而「补发」绕过脱敏（实测踩到，
`apps/diy2/tests/spool.test.ts` 的 S5 钉住）。判据一句话：**spool 序列化的是它下游实际收到的那一份**。

已知取舍：OTLP 没有去重语义，同一批重发会在后端看到重复 span —— 这是「宁可重、不可丢」。

## 6. 已知不做（写清边界，免得被当成漏了）

- **日志不上行时的采集端**：dev 的 Jaeger v2 只收 traces（`POST /v1/logs` 返回 404），
  所以「日志那一半」在这轮只有本地文件，没有外部观察面。
- **正文的行级脱敏**（把提示词里的敏感词打码）：不做 —— 开关是「全带 / 全不带」，
  按词打码会让「这一段到底是什么」变成第二个真相。
- **`diy2.request.*` 的哈希**：指纹（`sha256` 前 12 位）不脱敏 —— 它不可逆，且是「变没变」的唯一判据。
