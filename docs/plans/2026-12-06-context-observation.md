# 观测「实际发了什么」：三条路的成本对比与选择

> 档位：**候选**（结论已落地成代码 u142，但还没合并进 main；分支合并后这篇变定稿）
> 关联：u141 / u142 / u145 / u143 / u144
> 日期：2026-12-06

## 要回答的问题

用户的原话是「揣摩一下如何能更好的观测上下文实际发了啥，做到心中有底」。

翻译成可验收的：**一次模型请求到底发了哪些字节**，要能事后逐条查到 ——
不是「大概是 21k tok」这种估算，而是「这次请求的 system 是哪几节、messages 是哪几十条、各占多少」。

原来的处境是：只能拿到 `turn_settlements.usage` 的聚合数（inputTokens / outputTokens / cacheRead），
**看不到构成**。于是「为什么单次 2 万 tok」这种问题永远只能估。

## 三条路

### A. 宿主钩子（**选这条**）

在**已经存在于代码里的**旁路点挂钩子：`agent.ts` 的 `requestSink` → `providers.ts` 包 `fetch`。

| | |
|---|---|
| 拿得到 | 完整请求体（能 JSON.parse 到 system / messages / tools） |
| 成本 | 一个包装函数，约 60 行；`req.clone().text()` 一次本地读取 |
| 已有基础 | `llm-timing.ts` 的 `wrapFetchWithTiming` 早就在同一位置包 fetch（量四时刻） |
| 风险 | 与 timing 争同一个 `fetch` 参数（已用「先 timing 后 request」的嵌套解掉） |
| 不改 | 请求一个字节都不动（读的是 clone），响应不碰 |

**选它的决定性理由**：管道本来就全建好了，只差接线。
`ProviderConfig.traffic`（注释写着「##534 每次真发之后记一条」）→ `resolveProvider(home, model, traffic?)`
→ `agent-host.ts:111`，但 diy2 server **从没创建过 TrafficStore**，于是全链路传 undefined。
而 `openai.ts` 的 fetch 包装**早就在读** `req.clone().text()` 解析成 `reqBody`
—— 「唯一能看到真发了什么的位置」这个问题前人已经解决，只是没接上。

### B. 网络代理（mitm / 反向代理）

拦在 HTTP 层，抓原始报文。

| | |
|---|---|
| 拿得到 | 原始字节（含 header、chunk 边界、真实耗时） |
| 成本 | **高**：证书信任、端口占用、跨平台（macOS/WSL）、用户得改 baseURL |
| 顺带 | 能抓「第三方 SDK 绕开我们的代码直接发」的情况 |
| 风险 | 生产上架一层代理 = 多一个会挂的环节；TLS 中间人本身就是被质疑的东西 |

**不选**：为一个诊断能力引入常驻代理，代价与收益不相称。
真需要看原始报文（比如怀疑 SDK 改了我们的 body）时，临时起一个抓一次就够 —— 不必产品化。

### C. OTel traces

按 OpenTelemetry 语义把请求发到 collector。

| | |
|---|---|
| 拿得到 | 结构化 span（模型 / 耗时 / token），**属性里能塞摘要** |
| 成本 | 中：已有 `docs/plans/2026-11-30-otel-traces.md` 的埋点基础 |
| 局限 | OTel 的语义约定里没有「消息数组」这种结构；塞进去要么超长、要么丢形状 |
| 定位 | **对外监控**（把卡顿与参数导出给外部看板），不是逐条查上下文 |

**不选它做主路**：它擅长「趋势与告警」（P95 延迟、错误率），不擅长「这一次请求的第 37 条消息是什么」。
两者不是替代关系 —— 以后要接看板，A 的摘要可以作为 span attribute 一起发出去，那时再说。

## 结论

**A 为主路，C 留作对外监控，B 只在排障时临时用。**

## 落地后的实测结果（验证 A 真的能拿到）

真机跑一轮（turn 29，4 次请求），第一次拿到真实构成 —— **推翻了两个先前的估算**：

| 段 | 真实字节（最后一次请求） | 占比 |
|---|---|---|
| messages | 46,253 B | 51% |
| system | 26,048 B | 29% |
| tools | 18,473 B | 20% |
| 合计 | 90,774 B | 100% |

被推翻的两条：

1. **「对话历史几乎不占上下文」是错的** —— 我先前拿 checkpoint 里 8 条短消息（2,246 B）外推，
   得出 messages 只占 3.7%。真实是 **51%，最大的一块**。差 60 倍。
   原因：真实请求里带 40+ 条消息，含 assistant reasoning 全文与每次 bash 的完整输出。
2. **system 里 92% 是那一条 persona**（23,847 B），后面 7 个小节加起来才 2k。
   所以「系统上下文大」要往下追一层 —— 大的是那段长文，不是 facts / worktrees / units。

顺带验证了 diff 的价值：相邻两次请求 **system 与 tools 的指纹完全没变**，
只有 messages 在长（+2030 / +2030 / +1513 字节）。这正是用户要的「表现出变更」。

## 踩到的两个坑（都不报错，只是静默失效）

1. **`traffic` 参数属于另一个包**。`providers.ts` 用的是 `@ai-sdk/openai-compatible` 的
   `createOpenAICompatible`，它**没有 `traffic`**；我照 `@diy-agent/llm-provider` 的同名函数
   加了 `traffic: {...}`，TS 因为类型来自 ai-sdk 而**没报错**（多传属性被静默丢弃）→ `push` 永不调用。
   探针打出 `P0=1 / P1=1 / P2=0` 才定位到。修法：与 `onTiming` 一样包 fetch。
2. **`parseJournal` 是白名单**。我给 journal 加了 `request` 写入 + 类型，却没加解析分支
   → 文件里**写成功**、`parseJournal` 返回 `[]`，界面一条都读不到。
   修法：加分支，并在测试里钉住「commit 重写后 request 仍在」（`SIDECAR_TYPES`）。

两条共同的教训：**旁路代码不报错，只静默失效** —— 所以每一环都要有「写进去 → 读回来」的测试，
不能只测「写不抛」。

## 还没做的

- **UI 落地**：目前只有 `docs/demo/per-request.html` 这份可点草稿（真数据），
  还没改写进 `apps/diy2`（按硬规则要走 `@diy-agent/ui-shadcn`）。
- **工具名**：`tools` 段现在只有位置索引（`[4]`），因为 ai-sdk 发的是数组格式、没带 name。
  要在摘要里补 name，得从 `tools` 数组的元素里按 schema 取 `function.name`。
- **淘汰**：`request` 记录随会话日志增长（每请求约 200 B），还没做按天数清理。
