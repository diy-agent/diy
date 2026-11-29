# 极端条件怎么浮现到界面上 —— 业界机制调研与 diy 的落点（2026-11-29）

> 状态：候选（P0 已随本文件落地，见第六节；P1/P2 未做）
> 出处：房间 ##31「任务卡死bug」。由 `Cannot connect to API: write EPIPE`（一天 6 次）与首包 96.5s / 120.3s
> 的长尾引出：这两类问题**修完之后仍然无法复现**，所以「看不见」本身就是下一个问题。

## 一、为什么现在看不见

| 现状 | 后果 |
|---|---|
| 只有 `progress` 档位（quiet / slow / stalled）与终局 reason | 看得见「卡住了」，看不见「卡在哪一段、卡了多久、试了几次」 |
| 失败细节只在 `~/.diy2/log/app/*.log` 的 warn 行里 | 排障得跳出应用去 grep，且没有请求级时间线 |
| 长尾要靠真实流量撞 | 96.5s / 120.3s 那种 ttfb 今天再没复现过，等于**修完了无法证明修对了** |
| 故障注入只有「把斩杀线调小」（`DIY2_LLM_STALL_*`） | 能测「判死是否及时」，测不了「上游变坏时会怎样」 |

一句口径：**只做可观测量（observability）不够，得能主动造（fault injection）** —— 这是业界从「监控」走到「混沌工程」的那一步。

## 二、业界的五条路

### ① 故障注入 / 混沌工程（最直接解决我们「复现不了」的那条）

- **进程外、网络层**：`toxiproxy`（Shopify）把连接串到一个代理里，再用 API 注入 `latency` / `timeout` /
  `reset_peer`（就是我们那个 `EPIPE`）/ `limit_data`（流到一半断）。**最贴近我们这两个故障**，
  且不需要改一行业务代码。
- **K8s / 云上**：Chaos Mesh、LitmusChaos、AWS Fault Injection Simulator（FIS）、Gremlin —— 同理，只是在集群层。
- **服务网格**：Envoy / Istio 的 `HTTPFaultInjection`（`abort` 返回错误码、`delay` 注入固定延迟），
  对「HTTP 级延迟」最省事，对「TCP 层 EPIPE」无能为力。
- **原则**：Principles of Chaos Engineering（principlesofchaos.org）—— 先定**稳态假设**（例如「首包 p95 < 10s、
  重试率 < 5%」），再注入，再看是否偏离；不是随机搞破坏。
- **对我们的意义**：`EPIPE`、首包长尾、流中断这三件事都能在 lab 里被**确定性复现**，
  于是「修完了是否真修好」变成可验证的。

### ② 合成探针（synthetic monitoring）

- Datadog Synthetics / Grafana Synthetic Monitoring / Pingdom：定时从外部打一发最小请求，把可用性与延迟画成曲线。
- 对我们：`diy2 probe`（后台 job）每 N 分钟对着真网关打一发最小 token 请求，记 `ttfb / 总时长 / 是否失败`，
  UI 上一张 sparkline。价值是**把「今天怎么这么慢」变成有基线的曲线**，而不是靠某次卡死才想起看。

### ③ 记录 - 回放（record & replay）

- HTTP 层：VCR（Ruby）/ Polly.js / nock —— 把真实响应录成 fixture，测试里回放。
- dsh 里有 `@deepseek-ai/dsh-llm-replay`，思路相同：**真实 SSE 录下来**，之后脱离网络重放，
  于是「流到第 5 块断掉」这种极端时序也能进单测。
- 对我们：失败轮次自动留档（**只存元数据 + 时序，不存正文**），供事后重放与回归。

### ④ 结构化追踪 + 尾部采样

- OpenTelemetry 的 span event / attribute；Datadog 的 **tail-based sampling**（先看完整 trace 再决定留不留，
  于是「失败的、慢的全留，正常的按 1% 采样」）；Sentry 的 breadcrumbs（失败前 N 条上下文）+ issue 聚合去噪。
- 对我们：`entity-runtime` 已经有 OTel 日志接口（`##482`，默认 noop）；缺的是**请求级 span**：
  `request → headers → first-chunk → last-chunk` 四个时刻 + 每次尝试。

### ⑤ SLO / 错误预算

- Google SRE Workbook 的 burn-rate 告警：不追单个错误，追「错误预算烧得太快」。
- 对我们：把「首包 p95」「重试率」「停摆率」做成 UI 常驻指标（**超阈值才亮**），
  这样「极端条件」从「某次事故」变成「一条会变红的线」。

### 附：LLM 网关侧的做法

LiteLLM / Portkey 这类路由层会把 `retry` / `fallback` / `timeout` 的**每一次决策**记成事件并在看板上分开计数
（retry 率、fallback 率、按 provider 分）。OpenRouter 有公开 status 页。要点不是工具，而是
**「重试必须可计数」**——这正是 #687 补上的东西的最小版本。

## 三、映射到 diy：每条落在哪

| 机制 | 落点（现成的东西） | 缺什么 |
|---|---|---|
| 故障注入 | `pkgs.ts/model/provider/src/openai.ts` 已有 `fetchImpl` 包一层（记流量）；`types.ts: fetch?`、`provider-defaults.ts: fetch` 都是现成注入点 | 一个 `wrapFetchWithFaults()` + 只在 lab 生效的开关 |
| 合成探针 | `diy2` 的 job 机制（`background: true` 那套）+ `~/.diy2/` 数据根 | 一条 `diy2 probe` 命令 + 一张 sparkline |
| 记录 - 回放 | `session` 已有 journal（落盘）+ `run.failed` 的结构化事实（`overflow` / `stall` / `transport`） | 「失败轮次自动留档」的格式与位置 |
| 四时刻追踪 | `stall-watchdog` 的三相位；`progress` 广播；`traffic` 包 | **请求层打点**（`hooks` 那条，唯一 ready 的老账） |
| SLO 面板 | `progress` 的 stage 分档、`end-reason` 的分类 | 汇总（p50/p95）与阈值告警 |

## 四、建议三步（每步都能单独验收）

**P0（半天，最划算）**：故障注入 + 用现有 UI 看见

- `wrapFetchWithFaults(fetch, spec)`，`spec` 由 `DIY2_FAULT` 给，形如：
  - `epipe` —— 请求体写完前直接抛 `EPIPE`（复现今天那 6 次）
  - `headers-delay=120s` —— 拖到首包阈值才给响应头（复现 96.5s / 120.3s 长尾）
  - `mid-stream-reset@5` —— 吐到第 5 块断连（复现「流中断」）
- **只在 lab / dev 生效**：prod 启动时若发现 `DIY2_FAULT` 非空 → 打一条醒目日志并忽略。
- 验收：打开 `epipe` 跑一轮，界面上能看到「请求没能送达…已重新发起（第 1/2 次）」并最终成功；
  打开 `headers-delay` 能看到 stalled 档位与随后的重试。**不用等真实长尾。**

**P1（一天）**：四时刻 + 诊断抽屉

- 请求层打点：`{ turnId, attempt, reqAt, headersAt, firstChunkAt, lastChunkAt, outcome }`，
  随 journal 落盘（与 `run.failed` 的 `transport/stall/overflow` 同一条事实链）。
- UI：一个抽屉列出最近 50 轮的四时刻 + 重试次数 + 结局，顶部给 p50/p95。

**P2（可选）**：合成探针 + 尾部采样

- `diy2 probe`（后台 job）每 5 分钟一发，落 `<home>/probe/*.jsonl`，UI 上一张曲线；
- 失败轮次全留档、成功轮次按比例采样（等价于 tail-based sampling，只是数据量小到手写就够）。

## 五、明确不做的

- **不做常驻混沌**：注入只在 lab / 测试里开，生产不挂（否则污染真实数据与统计）。
- **不存对话正文**：留档只存时间、token 数、状态码、错误分类 —— 正文已经在 session 里，没必要抄第二份。
- **不引第三方二进制**（toxiproxy / Chaos Mesh）：我们的形态是单机 Electron 应用，进程内包一层 fetch
  就能拿到同样的能力，装个代理反而多一层运维。

## 六、P0 已落地（怎么用）

```bash
DIY2_FAULT=epipe ./sha.sh lab --app diy2            # 每次模型请求都抛 EPIPE（复现今天那 6 次）
DIY2_FAULT=headers-delay=120s ./sha.sh lab --app diy2  # 首包拖 120s（复现 96.5s / 120.3s 长尾）
DIY2_FAULT=mid-stream-reset@5 ./sha.sh lab --app diy2  # 吐 5 块后断连（复现流中断）
```

- 实现在 `pkgs.ts/agent/entity-runtime/src/fault-inject.ts`，挂在 `providers.ts` 的 `createOpenAICompatible({ fetch })`；
  没配 env 时**原样返回 `globalThis.fetch`**（零开销）。
- 配了就把那句「故障注入：…」打出来（认不出来的原值也打），免得「以为打开了其实没打」。
- 验收已做：`DIY2_FAULT=epipe` 下真实模型的第一次请求抛的就是 `Cannot connect to API: write EPIPE`
  —— 与 2026-11-29 日志里那 6 条一致；配合 #687，「重试事件」会在时间线上出现两条再落到结论。

## 七、待定

- 诊断抽屉挂在哪个页签：`##42` 的「app 监控」页在做同一件事，**先问那边要接口，别各写一份**。
- `diy2 probe` 要不要计费额度上限（每 5 分钟一发，一天 288 发小请求，成本可忽略但要有闸）。
