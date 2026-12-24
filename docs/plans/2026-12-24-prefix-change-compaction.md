# 前缀变更触发的「整段清空」——生产评估与选项

> 状态：草稿
>
> 2026-12-24 生产 review（批 9 / u36）。只做评估与方案，不改任何行为。

## 现象（生产实测，25.7 小时窗口）

`compactions.diagnose({})` + `compactions.list()`（60 次压缩，`0.0.4-dev.202612240343.43d5a7f26` 之前一晚的数据）：

| 指标 | 数值 |
|---|---|
| 压缩总次数 | 60（auto 55 / manual 5） |
| 触发原因是「前缀类」 | **55 / 60**（help 段变了 17、工具定义变了 26、缓存前缀预检未过 10、static-changed 0） |
| 其中 waterline（水位/超窗） | 0（其余 5 次是手动） |
| 前缀类压掉的条目 | **17,424 条**（全部 19,369），before 30.8M chars |
| 压完后 entries 平均 | **1.0**（`summarized = false` 60/60：一条不留、也不写摘要） |
| 压缩后 3 轮内调用 history 召回 | 54 / 60 = **90%** |

也就是说：这一晚的「压缩」几乎不是水位压缩，而是**每次重启/部署后，所有活跃 bot 各丢一次整段上下文**（help 段或工具描述一变就触发），然后靠 `history.timeline/messages` 把历史重新读回来。

## 机制（代码路径）

1. `bot-runtime.ts` 启动/进入会话时比对三枚指纹：`presentation`（策略）、`helpSig`（help 段）、`staticSig`（toolsHint / 输出约定）→ 不一致记 `pendingResetKind`。
2. 工具定义逐工具摘要 `toolsDigest` 变了 → `syncTools` 记 `tools-changed`。
3. `applyPendingDrift` → `TurnEngine.noteUncontrolledChange(...)` → 下一轮轮首 `compact({ force: true, budget: { keepTurns: 0 } })`（`turn-engine.ts:1793`：**强制 0 轮，不看配置的 keepTurns**）。
4. 发前缓存前缀预检未过（`decision.cause === 'prefix'`）→ 同样 `compact({ force: true, keepTurns: 0 })` 重建后重发。
5. 压完 `summarized !== true` → 钉一条 `selfcheckInstruction`（八维自查，提示调 history）→ 这一轮继续跑。

当初强制 0 的理由（代码注释原话）：旧前缀已不可命中，留最近 N 轮也救不回缓存，只会让旧历史与新 system 混着发。

## 为什么它成了问题

1. **部署即失忆**：help 段是 `apiHelp` 现拼的（任一 API 域名/方法增删都变）——本次就是加了 `wait` / `compactions` 两个域。工具描述的任意改字（如改 batch、journal 的描述）同样触发。一次部署 ≈ 所有活跃 bot 各一次整段清空。
2. **成本走反方向**：清空后首请求确实变小（system + 自查 + 新消息，全价但便宜），但 **90% 的会话会在 3 轮内去读 history**——那几条请求是**大上下文、缓存未命中**的全价请求；再加一轮往返延迟。
3. **诊断被淹没**：`byReason` 里前缀类占 92%，真正的水位压缩只剩 0 —— 「触发线太高/太低」这类问题看不出来。
4. **用户体感**：模型刚做完事就被换段，只能「我先回顾一下之前的对话」重读 → 慢、费、像失忆。

## 选项（成本 / 缓存影响）

### A. 维持现状（0 轮 + 八维自查）
- 首请求最小（全价但小）。
- 代价：失忆 + recall 轮（每轮大上下文全价）+ 体感差。**不推荐作为唯一策略**。

### B. 换段但保留最近 K 轮（`keepTurns=K`，如 4~8）
- 首请求 = 新 system + 最近 K 轮 + 自查（全价，但 token 量 = K 轮的量）。
- 之后同段内恢复缓存命中（新前缀固定了）。
- 与「旧历史混新 system」的顾虑无关：transcript 里的旧 assistant/tool 消息在新 system 下仍合法（只是 system 文案变了）。
- 需要产品定 K（或做配置项 `compact.prefixChangeKeepTurns`，默认先 0 保持现状、试 4/6 看成本）。

### C. 换段 + 摘要（`summarize=true`）+ 保留 N 轮
- 当前 60/60 都 `summarized=false`；摘要多一次小模型请求（省不下多少），换 prose 衔接。
- 建议作为 B 的可选项，不要单独上（多一次调用、摘要质量不可控）。

### D. 少触发（治本，收益最大）
1. **help 段稳定化**（直接消灭 17/60）：`apiHelp` 的「域名清单」不随方法增删进 system help —— 或把 help 段的易变部分（域名/方法列表）挪到 user 增量 / 只列已用到的域；`helpSig` 只对真正常用的不变部分取指纹。
2. **工具描述变更收敛**：工具描述改字也会破 AI SDK 拼出的前缀（不可避免），但要把「描述文案」和「schema」分开管理、变更随发布说明一起（减少夜间小改）。
3. 文档性改动（help）与契约性改动（schema）触发的「期望保留轮数」可以不同：契约改 → 0 轮合理；文档改 → 保留 K 轮。

### E. 观测补齐（零成本）
- `compactions.diagnose` 增加「前缀型占比」（byReason 已能算，但缺一个显式指标/告警）；`loops` 已在本批 u32 加上。
- 把「换段型压缩的 recall 成本」并进 `cost-by-context`：`compaction.source` 已有，可按 source/ reason 聚合「换段后 N 轮的花费」。

## 建议落地顺序

1. **D1（help 段稳定化）** —— 单点收益最大、无行为风险（改的只是 help 文档的分段/何时算变）；
2. **B 配置化**（`prefixChangeKeepTurns`，默认 0，灰度到 4/6 用 7 天数据比「多付 / recall 轮 / 延迟」）；
3. **E**（诊断占比 + 成本归因）；
4. C 看 B/E 数据再决定。

## 为什么这次没顺手改行为

- B 需要产品定 K，且牵动「换段」语义里 `onSegmentReset` / `known-reset` 白名单 / 预检（换段后必须一次全价命中新前缀）——不是低风险小改；
- D1 会动 help 文档的呈现（模型看到的 help 变短/换位置），属于提示词口径变更，应单独一批验证（lab + 生产观察一轮）；
- E 已部分在 u32 做掉（diagnose `loops`）。

## 关联

- 批 2 u8（staticSig）/ u9（diagnose）/ u11（recall metrics）
- `pkgs.ts/agent/agent/src/turn-engine.ts:1793`、`pkgs.ts/agent/entity-runtime/src/bot-runtime.ts:2737`
- 数据来源：生产 `api.compactions.list / diagnose / recall`（2026-12-24 12:30 左右）
