# 观测后端选型：Logfire 免费档 + 备选（2026-12-01 核对）

> 状态：**草稿**（分支 `57-logfire-diy2`）。数字均来自官方页面，核对于 2026-12-01；**价格会变，用前请点开链接复核**。
> 背景：diy2 已经是标准 OTel（`apps/diy2/server/trace.ts` / `log.ts`），所以**换后端只换 endpoint + 认证头**，不改代码 —— 见 `docs/logfire-export.md`。

## 1. 一句话选型

- **继续用 Logfire Personal 就够**：10M records/月、3 个项目、SQL 直查 + AI 面板，对我们的量级（一天几百条 span）几个月都碰不到上限。
- **要「数据不出本机」或多人协作**：Langfuse 或 Phoenix 自托管（开源、零费用、运维自己扛）。
- **要通用 APM（主机/容器/DB 指标 + trace/log 一体）**：SigNoz 自托管；云版按 GB 计费。
- **只是本机排查**：diy2 已有的本地 jsonl（`<home>/log/{trace,app}/`）就是「零成本自托管」，OTLP 是**额外**一条出口，不是替代。

## 2. 对比表（只写核实过的）

| 服务 | 免费档 | 额度 | 数据保留 | 自托管 | 备注 |
|---|---|---|---|---|---|
| **Logfire Personal** | 免费、永久、无需信用卡 | **10M records/月**（logs+spans+metrics 合计，等价 $20；**硬上限，超了暂停写入，不会产生账单**） | 30 天 | 仅 Enterprise 可自托管 | 3 个项目；1 席位 + 2 只读 guest；SQL 可查（PostgreSQL 方言）+ 内置 MCP；AI 面板靠 `gen_ai.*` 属性 |
| **Logfire Team / Growth** | 每档同样含 $20 用量（10M） | 超出 **$2/百万 records** | 更长（按档） | 同上 | 多席位、更多项目；适合多人共享一个组织 |
| **Langfuse Cloud** | Hobby 免费、无需信用卡 | **50k units/月** | 30 天 | ✅ 开源自托管（Docker/K8s/Terraform） | 2 用户；全功能含限制；Core $29/月。LLM 专向（trace/prompt/evals/gateway） |
| **Arize AX** | Free（无需信用卡） | **25k spans/月**、**1 GB/月** ingestion | 15 天 | 另有 **Phoenix OSS** 自托管 | 用户/evals 不限；AX Pro $50/月 |
| **SigNoz Cloud** | 自托管版免费（开源） | 云版 **$49/月含 $49 用量** | 15 天（可加钱延长） | ✅ 开源自托管 | traces/logs **$0.30/GB**（15 天档）；metrics $0.10/百万 samples。通用 APM |
| **本地 Jaeger / Tempo / VictoriaTraces** | 全免费（自有机器） | 只受硬件限制 | 自己定 | ✅ | 零外发、零账单；代价是自己运维 + 没有 AI 面板 |

> 未核实（页面是纯 JS 渲染、抓不到数字，用前请自查）：LangSmith 免费档额度、Grafana Cloud 免费层额度、Honeycomb Free 额度。
> 链接：LangSmith <https://smith.langchain.com/pricing> · Grafana <https://grafana.com/pricing/> · Honeycomb <https://www.honeycomb.io/pricing>

## 3. 怎么选（按我们自己的约束）

| 你的诉求 | 选它 | 理由 |
|---|---|---|
| 本地单机 + 不想运维 + 要 AI 面板 | **Logfire Personal** | 免费档够大；`gen_ai.*` 属性一到就有 Agents 页；SQL 直查比翻 UI 快 |
| 数据不出本机 / 客户数据合规 | **Phoenix OSS** 或 **Langfuse 自托管** | 开源、可离线；代价是运维（DB、升级、备份） |
| 要看主机/容器/DB 指标一起 | **SigNoz 自托管** | 通用 APM；云版按量计费比 Logfire 的 records 计费更"重" |
| 只想本机 grep，不给任何云端 | 已有的 `<home>/log/*.jsonl` | diy2 缺省就是这条路（OTLP 是额外出口） |

## 4. 两个坑（跟计费/保留直接相关）

1. **Logfire 按「records」计费，不按 GB**：一条 span / 一条日志都算 1 个 record；但**单个 record 超过 5 KB** 会收到提醒邮件。所以「把 prompt 正文塞进 span 属性」是最容易把额度吃掉的写法 —— 这也是我们只打 `gen_ai.*` 元数据、不打 messages 的原因之一。
2. **Personal 是硬上限**：10M 用完就**暂停写入**，不会产生账单。对个人项目是好事，但也意味着「某天突然没有新数据」不是故障，是额度到了（`/pricing` 页面「Once you hit the limit, ingestion pauses」）。

## 5. 来源

- Logfire 定价：<https://pydantic.dev/pricing>（Personal 10M/月硬上限、3 项目、30 天、1+2 席位）
- Logfire 计费规则：<https://pydantic.dev/docs/logfire/manage/logfire-costs/>（$20 ≈ 10M records、超出 $2/百万、5 KB 预算）
- Langfuse：<https://langfuse.com/pricing>（Hobby 50k units/月、30 天、2 用户；Core $29）
- Arize AX：<https://www.arize.com/pricing/>（Free 25k spans/月、1 GB、15 天；Pro $50）
- SigNoz：<https://signoz.io/pricing/>（云 $49/月含用量、$0.30/GB；自托管开源）
