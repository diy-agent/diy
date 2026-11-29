# 极端条件怎么浮现到界面上 —— 业界机制调研与 diy 的落点（2026-11-29）

> 状态：候选（P0 落在 **dev 仓**，见第六节；P1/P2 未做）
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
| 故障注入 | **dev 仓 `@diy-agent/dev-chaos`**：把网关换成可控的一跳（代理）。产品侧唯一要动的是 lab 数据根 `model.yaml` 的 baseURL（配置，不是代码） | 已落地（2026-11-29） |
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

## 六、P0 落在 dev 仓（怎么用）

**2026-11-29 用户裁：不做进产品。** 先做过一版「进程内 fetch 注入」（`DIY2_FAULT`，PR #688），
按这个口径已经撤回 —— diy2 是给用户用的工具，不该长开发期的东西。

落点改成 dev 仓的代理 `@diy-agent/dev-chaos`（`~/git/diy/dev/pkgs/dev-chaos`）：

```bash
cd ~/git/diy/dev
./sha.sh chaos proxy --fault epipe --fail-first 1     # 只坏前 1 个请求，之后转发
./sha.sh chaos proxy --fault headers-delay=60s        # 首包拖 60s
./sha.sh chaos proxy --fault mid-stream-reset@5       # 吐 5 帧后断流
./sha.sh chaos ls                                     # 录到的 case（按分类）
./sha.sh chaos replay build/chaos/cases               # 脱离网络按原时序重放
```

接线只有一步（**配置，不是代码**）：把 lab 数据根的 `model.yaml` / `providers.custom.yaml` 里
`baseURL` 指到 `http://127.0.0.1:4517/inference/go/openai/v1`，再起 lab。

为什么是代理而不是产品内开关：

- 回放要能在真实链路（provider → agent → session → RPC → UI）上重演，而这一跳刚好是产品与上游之间唯一的缝隙；
- **响应帧原文只有在这里才留得下来**：产品的 `traffic` 只记请求体与 ttfb（`openai.ts:99-109`），
  日志里只有 warn 行 —— 「首包 96s」「吐 5 块断流」这一半事实产品自己没存过；
- 开发期能力不进产品发布物，也不跟着产品的契约演进。

实测（真网关）：第 1 发 `Connection reset by peer`，第 2 发正常吐 11 帧、头 1443ms，代理录到
`transport/epipe` 一条 case。

## 七、待定

- 诊断抽屉挂在哪个页签：`##42` 的「app 监控」页在做同一件事，**先问那边要接口，别各写一份**。
- `diy2 probe` 要不要计费额度上限（每 5 分钟一发，一天 288 发小请求，成本可忽略但要有闸）。
