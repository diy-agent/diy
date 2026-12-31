# 缓存 TTL 兜底与压缩触发重规划（Work #321）

> 日期：2026-12-31 · 状态：草稿（待 @bot 过目后动手）
> 背景：5 分钟 TTL 兜底 + 轮内压缩 + 前缀预检时间窗三个缺陷叠加，导致 turn 199 整轮被二次强制压缩删除（详见 §1）。

## 1. 事故链（已查实）

| 时间 | 事件 |
|---|---|
| 20:54 | turn 199 开始（264 条消息） |
| 20:55→21:08 | 运行 `bash`（12.4 分钟） |
| 21:08:08 | `idle ≥ TTL`（open-design 不在固定表 → 5m 兜底）→ 轮内压缩 #370，删 198 条、登记换段 |
| 21:14 / 21:24 | 本轮仍用压缩前 264 条快照发后续请求，`lastRequestDigest.at` 被推到 21:24 > 换段登记 21:08 → 换段被「越过」 |
| 21:29 | turn 200 从压缩后 58 条重建 → 预检判 `unexpected` → 兜底 0 轮强制压缩 #371，删掉整个 turn 199（54 条 / 88k 字符） |

根因是**设计**而非单点参数：TTL 兜底太短（5m）、轮内压缩「压完本轮仍用旧快照发」、预检只按时间窗认换段、`unexpected` 兜底会做破坏性删除。

## 2. 代码现状锚点

| 位置 | 现状 |
|---|---|
| `apps/diy/server/cache-state.ts` | `CACHE_TTL_FALLBACK_MS = 5m`；固定表 `opencode-go → 40m`；`cacheTtlOf()` 缺省回落 5m |
| `apps/diy/server/cache-ttl.ts` | 生存分析估算（30d 窗口、贝叶斯平滑 + isotonic、p*=10%）；`MIN_OBSERVATIONS=100` 不足 → 回调固定表；`MAX_MS=24h`；已剔除 known-reset / unexpected / 压缩干预 |
| `pkgs.ts/agent/agent/src/turn-engine.ts:1925` | 轮首：`cacheExpiredTriggerOf`（idle = `now - lastRequestStartedAt`，即请求**开始**时刻）→ 强制压缩 |
| `pkgs.ts/agent/agent/src/turn-engine.ts:2215` | 轮内 `onWatermark`：watermark / cache-expired 都会**真压一次**（但本轮仍用旧快照发） |
| `pkgs.ts/agent/agent/src/agent.ts:782` | 轮内 `cacheExpiredTriggerOf`（同样用请求开始时刻） |
| `pkgs.ts/agent/entity-runtime/src/bot-runtime.ts:3016` | 发前预检：`resetsSincePrev = resets.filter(r => r.at > prev.at)`，按时间窗认换段 |
| `pkgs.ts/agent/agent/src/turn-engine.ts:2427` | `prefix/break` 兜底：0 轮强制压缩 + 换段重发（**删消息**） |
| `pkgs.ts/ui/entity-chat/src/cacheChip.ts` / `CacheChip.tsx` | 仍展示「缓存已过期」红色提示 |
| `pkgs.ts/app/diy-runtime/src/config.ts` | 全局配置只有 `compact.json`（`triggerTokens`/`keepTurns`）；无 TTL 兜底项 |

数据现状（本机 `~/.diy/diy.db`，近 30 天）：`started_at` 自 2026-12-30 起有记录（近 7 天 8342/37670 行，其余老行 NULL）；`at` 始终有。起止两个时间点**已记**，不改字段。

实测分桶（近 30 天，hit = cache_read/input）：

| provider | 0–5m | 5–15m | 15–30m | 30–60m | 1–4h | 4–24h |
|---|---|---|---|---|---|---|
| open-design | n=2218 · 0.983 | n=20 · 0.58 | n=5 · 0.559 | n=3 · 0.514 | n=4 · 0.593 | n=1 · 0 |
| opencode-go | n=56266 · 0.977 | n=657 · 0.897 | n=255 · 0.799 | n=184 · 0.641 | n=157 · 0.194 | n=115 · 0.055 |
| commandcode | n=15503 · 0.978 | n=153 · 0.805 | n=108 · 0.297 | n=65 · 0.089 | n=47 · 0.016 | n=31 · 0.043 |
| tencent-tokenhub | n=5068 · 0.979 | n=60 · 0.919 | n=24 · 0.837 | n=14 · 0.679 | n=14 · 0.213 | n=17 · 0.052 |

结论：**短空闲（<5m）普遍 ~97% 命中**，5 分钟绝不是合理的兜底；不同 provider 的断崖位置差别很大（opencode-go ~1–4h、commandcode ~15–30m、open-design 数据太少）。→ 兜底上界应给 24h，具体由历史数据估计；小样本直接用兜底。

## 3. 设计原则（综合用户口径 + 三方意见）

1. **TTL 是压缩决策的输入，不是压缩事件**（ChatGPT）。
2. **轮内只记 intent（pending），轮首统一决策**（@bot + ChatGPT）。轮内不真压，避免「换段登记早于同轮后续旧快照请求」的时序 bug 再次出现。
3. **24h 只是无数据时的兜底上界**；估计只能往「更短」修，不能低于模型下界（豆包：`T_eff = clamp(T_hat, T_lower, T_fallback)`）。
4. **历史统计区分三类**：TTL 退化 / 服务器异常 / 前缀变化；服务器异常样本不进 TTL 证据（ChatGPT + 豆包）。
5. **`unexpected` 不触发破坏性压缩**：只换段重建，不删消息（ChatGPT）。
6. **起止时间都记录、只改算法不改字段**（用户）；idle 起点改用**请求结束时刻** `at`。
7. **不再向用户提示「缓存已过期」**（用户）。
8. 压缩卡必须写清**原因 + 数据**（用户）。

## 4. 方案

### 4.1 全局配置项：`cacheTtlFallbackMs`（默认 24h）

- 新文件 `<home>/cache.json`：`{ "fallbackTtlMs": 86400000 }`（**不塞 compact.json**；compact.json 只管触发线/保留轮数）。
- `config.ts` 读盘：非法 / 缺失 → 24h；`config.cache.fallbackTtlMs` 就地可改（同 compact 模式）。
- 新 RPC：`cacheConfig.get` / `cacheConfig.save({ fallbackTtlMs })`（`null` = 复位 24h）。保存后同步进程内估算器（下一次刷新即生效）。
- UI：设置 → 压缩 页里新增「缓存 TTL 兜底（无历史数据时）」一个输入项（单位小时，默认 24）。*待 @bot 确认是否放压缩页还是另开「缓存」段。*
- `cache-state.ts`：删 `CACHE_TTL_FALLBACK_MS = 5m` 与固定表 40m 的兜底角色；`cacheTtlOf` 改为读配置（默认 24h）。固定表 `opencode-go → 40m` 可保留为 `T_lower` 参考下界（或统一 5m 下界，见 4.2）。

### 4.2 TTL 估计（`cache-ttl.ts`）

数据不变（`agent_turn_requests` + `agent_context_compactions`），只改算法：

1. **观察**：同一 `(chat, bot)` 相邻请求，`gap = cur.startedAt - prev.at`（上次请求结束 → 本次请求开始；老行 `started_at` 为 NULL 时退回 `at`）。`fail = cache_read/input < 0.5`（阈值可留）。
2. **剔除**：区间内有压缩干预；`prefixVerdictKind ∈ {known-reset, unexpected}`（前缀变化类）；**服务器异常桶**（见 3）。
3. **服务器异常点分类统计**（新增）：
   - 只针对「短 gap」（`gap < T_lower`，T_lower 默认 5m）却 fail 的请求；
   - 按 `floor(cur.at / 5min)` 分 wall-clock 桶，按 provider 聚合；
   - 桶内样本 `n ≥ 8` 且 miss 率 `≥ max(30%, 3 × 近 7 天同 provider 短 gap 基线)` → 标 `incident`；
   - incident 桶内所有样本**不计入** TTL 估计，单独计数进 `details[provider].incidents`（供压缩卡/排障展示）。
   - 分类标签：`ttl-degraded`（长 gap 正常降）/ `server-incident`（短 gap 也掉且成桶）/ `prefix-change`（已剔除）。
4. **估计**：沿用现有贝叶斯平滑 + isotonic + `T_hat = min{t : f(t) ≥ p*}`（p*=10%）；
   - `T_eff = clamp(T_hat, T_lower, T_fallback)`；`T_lower` 取模型声明 TTL（参考 opencode 的 `cache.ttl` 口径；未声明 → 5m）。
   - 有效观察 < 阈值（现 100，可选 200）→ 直接 `T_fallback`（24h），并标 `estimated: false`。
   - 结果按 provider 存（10 分钟刷新，运行时读内存快照）。
5. `details` 增加：`incidents: number`、`fallbackMs`、`lowerMs`，以及分桶命中率表（压缩卡取当前 gap 桶用）。

### 4.3 统一判定 `shouldCompact` + 触发时序修复（u4，P0）

- **轮内（step ≥ 1）**：`cache-expired` 不再触发真压。`agent.ts` 里 `cacheExpiredTriggerOf` 只置 `pendingCacheExpired = true`（记录 idle、T_eff、来源），不再叫 `onWatermark` 压缩。
  - 轮内水位 guard-fold（`onGuardFold` / 折点换段登记）保持不变（#1419/#1420 的修复）。
  - `onWatermark('watermark')` 的真压也改成只置 `pendingWatermark = true`（与 cache-expired 一起走轮首统一判定）。*待 @bot 确认：轮内水位真压是否也一并取消（我倾向取消，与「轮内只记 intent」一致；轮内仍有折叠视图，压不动时由 overflow 兜底）。*
- **轮首 `shouldCompact(facts)` 一个纯函数**，输入合并三类信号，输出 `{ compact: boolean, reason, data }`：
  - `context-watermark`：`used ≥ triggerTokensOf(W)`（现有水位线，含 `compact.json triggerTokens`）；
  - `cache-ttl`：`idle(now - lastRequestEndAt) ≥ T_eff` 且 `tokens ≥ CACHE_COMPACT_MIN_TOKENS`，且该 provider 为动态估计（`estimated`）或走兜底（reason 区分 `cache-ttl-estimated` / `cache-ttl-fallback`）；
  - `cache-hit-drop`：按历史估计表，当前 gap 所处桶的历史命中率已跌到「降幅边缘」——用 `f_provider(gap) ≥ p*` 表达（即在这条 gap 上发请求期望 miss 概率 ≥10%）；
  - 不可控前缀变化 / 换模型（现有 `forceReason`）仍优先，保持强制 0 轮行为。
- **idle 起点**：`now - lastRequestAtEnd`（`at`，请求结束时刻）。`started_at` / `at` 都已记录，只改算法。
- **`unexpected` 不再删除消息**：`turn-engine.ts` 的 `prefix/break` 分支去掉 `this.compact({ force, keepTurns: 0 })`，改为只登记换段（`onSegmentReset`）+ 重建重发；重建预算 `MAX_PREFIX_REBUILDS` 不变；仍破 → 报错（不删消息）。
  - 同时修 §1 的时序根因：轮内不再压 → 不再产生「早于后续请求的换段登记」；轮首压缩后立刻 `await onSegmentReset`（现已有）保证晚于上一条请求。

### 4.4 压缩卡（CompactEvent）写清原因 + 数据

- `reason` 用枚举 + 一句话：`context-watermark` / `cache-ttl-estimated` / `cache-ttl-fallback` / `cache-hit-drop` / `manual` / `forced-uncontrolled` / `prefix-overflow` / `prefix-break`。
- 自动压缩事件带 `data`（新增可选字段，向后兼容）：
  - `idleMs`、`ttlMs`、`ttlSource: 'estimated' | 'fallback'`、`providerTtl: { estimated, observations, incidents, fallbackMs }`；
  - 当前 gap 桶的历史命中率 `bucketHitRate` / 期望 miss 率 `f(gap)`；
  - `tokensBefore` / `tokensAfter` / `dropped`（已有）。
- UI 压缩卡（TraceLedger `compactRowOf` / 压缩事件条目）显示 reason 文案 + 上述数字（例如「缓存 TTL 估计到点：空闲 2.1h ≥ 估计 1.0h（provider opencode-go，观察 1600，服务器异常点 2 个）；当前桶历史命中率 19%」）。

### 4.5 移除「缓存已过期」提示

- `cacheChip.ts`：去掉 `expired` 态文案与红色告警；只在有动态估计时显示「缓存剩 ~N 分」（`cacheTtlFor` 来源为 estimated 才显示；兜底 24h 不显示，避免误导）。
- `CacheChip.tsx`：去掉「缓存已过期：下一轮未命中…；点这里打开压缩面板」的 title；不再把 chip 当压缩入口（需要时可保留打开面板但不写过期）。
- BotCard 相关文案同步清掉（如仍有）。

## 5. WorkItem 映射（#321）

| WorkItem | 本方案对应 |
|---|---|
| u1 重规划方案 | 本文档 |
| u2 TTL 兜底配置 + 去「缓存已过期」提示 | §4.1 + §4.5 |
| u3 服务器异常点统计 + 命中率降幅触发 + 压缩卡 | §4.2 + §4.4 |
| u4 修轮内压缩时序 bug | §4.3 |

## 6. 文件改动清单（初）

- `pkgs.ts/app/diy-runtime/src/config.ts`：读 `<home>/cache.json` → `config.cache.fallbackTtlMs`（默认 24h）。
- `apps/diy/server/cache-state.ts`：去 5m 兜底；`cacheTtlOf` 接受 fallback 参数。
- `apps/diy/server/cache-ttl.ts`：服务器异常桶、clamp、fallback 参数、details 扩展。
- `apps/diy/server/app.ts`：`cacheConfig.get/save` RPC；估算刷新传 fallback；`cacheTtlMsOf` 注入；事件落账带 data。
- `pkgs.ts/agent/agent/src/context-guard.ts` / `agent.ts` / `turn-engine.ts`：轮内 pending 化、轮首 `shouldCompact` 纯函数、idle 用 `at`、`prefix/break` 不删消息。
- `pkgs.ts/agent/compaction/src/compaction.ts` / `compact-config.ts`：reason 枚举、data 字段。
- `pkgs.ts/ui/entity-chat/src/cacheChip.ts` / `CacheChip.tsx` / `TraceLedger.tsx`：去过期提示、压缩卡显示。
- `apps/diy/src/workbench/CompactConfigView.tsx`：新增 TTL 兜底输入项。

## 7. 测试与验收

- 纯函数单测：`estimateCacheTtl`（服务器异常桶剔除、clamp、fallback、小样本）、`shouldCompact`（三类信号 + force 优先）、`cacheStateOf` / `cacheChipViewOf`（无过期态）。
- 时序回归：重放 #321 事故（轮内 cache-expired → 只 pending，不压；轮首统一判定；unexpected 只换段不删消息），断言不出现 0 轮删除。
- `./sha.sh check fast` + 相关 vitest；改动合入后与本机实际历史数据跑一次估算对照（重算 provider TTL 表并输出）。

## 8. 待 @bot 确认的接口形状

1. 配置落盘：新文件 `<home>/cache.json`（`fallbackTtlMs`）+ RPC `cacheConfig.get/save`，UI 放「设置 → 压缩」页 — 可否？
2. 轮内 `watermark` 真压是否一并取消改为 pending，仅保留 guard-fold 折叠视图（我倾向取消）。
3. `unexpected` 兜底改为「只换段重建、不删消息」—— 可否？
