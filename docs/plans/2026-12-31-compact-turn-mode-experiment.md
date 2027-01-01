# 实验：轮内压缩 vs 轮间压缩对后续任务执行的影响（#272 u7）

> 状态：候选（装置已建、已实跑 run2–run6；2027-01-01 按 Work #334 新压缩语义 + 用户新口径 ≤256KB 小消息更新）。装置：`scripts/exp-compact-turn.mts`。
> 出处：Work #315（cops，2026-12-31 从 dev 收回）；原需求 #272 u7。
> 2027-01-01 口径（用户）：测试消息规模缩到 ≤256KB 小消息，不用 1M big-read 大样本；判轮内 vs 轮间差异即可。

## 0. 要回答的三个问题

1. **轮内压缩是否损害执行** —— 在轮中途（一个 turn 的 steps 之间）压缩并换段，会不会丢目标、丢状态、
   重复劳动，导致完成度下降 / 步数暴涨 / 花费上升？
2. **跨轮是否真实「逻辑完整单元」** —— 把一轮在步数上限处掐断、下一轮发「继续」接上，
   模型接得上吗（不重复、不忘记做完的）？
3. **能否人为缩短单轮步数改多轮执行** —— 用 `--max-steps` 小值 + 多轮「继续」把压缩推到轮首触发
   （轮间），能否替代轮内压缩，代价（轮数 / 总步数 / 花费）是什么？

## 1. 机制真源（代码里实际怎么触发）

> **2027-01-01 起（Work #334）**：`triggerTokens` 已删 —— 轮首 / 轮内统一用 `ceilingRatio` + `foldToRatio` 一对比例，
> 配置在 `<home>/bot/compact/compact.yaml`。窗口预算 `W = 窗口 − limit.output`
> （deepseek-v4.1-flash-eco-1214：1,000,000 − 384,000 = 616,000）→ `0.035 × W = 21,560` / `0.01 × W = 6,160`。
> （轮内 `context-guard` 的 `windowTokens` 传的是**原始窗口** 1,000,000 → 同比例下 35,000 / 10,000；
> 同一对比例两条线差 1.6×，见 `docs/compact-turn-mode-experiment.md` §1。）

| 触发点 | 代码 | reason / 条件 |
|---|---|---|
| 轮首水位 | `pkgs.ts/agent/agent/src/turn-engine.ts` `runTurn` 开头 `shouldCompact` → `this.compact({ origin: 'auto' })` | `轮首水位到触发线`：开轮时 `usedTokens ≥ W × ceilingRatio`（缺省 0.90）就压（`keepTurns` 缺省 0 → dropAll；`strategy` 缺省 fold） |
| 轮内护栏 | `turn-engine.ts` `onWatermark` + `pkgs.ts/agent/agent/src/context-guard.ts` | `used ≥ W × ceilingRatio` → 折叠**当步视图**到 ≤ `W × foldToRatio`（折点锁住，再超才再折一档）；只改视图 + 换段（`onGuardFold`），**只打 pending**；真压留到下一轮轮首 `shouldCompact`（Work #321）。`minCollapsibleChars`（缺省 2000）只折得动 ≥ 它的工具输出正文 |
| 超窗 | `turn-engine.ts`（provider 回 overflow 后） | 强制压缩再重试 |
| 前缀预检未过 | `turn-engine.ts` | 换段 + 重发 |
| 缓存过期 | `turn-engine.ts` 轮首 | `idle ≥ TTL 且总量 ≥ 100k`（`CACHE_COMPACT_MIN_TOKENS`） |

**配置**：`<home>/bot/compact/compact.yaml`（`ceilingRatio` / `foldToRatio` / `foldHeadChars` / `foldTailChars` /
`minCollapsibleChars` / `toolOutputMaxBytes` / `toolOutputMaxLines` / `toolResultHardLimitBytes` / `strategy` / `keepTurns`），
启动时读一次；没写 / 非法 → 回缺省。

**步数上限**：`--max-steps`（`config.maxSteps` 覆盖，内核缺省 200）。到顶收尾 `max-steps`，页脚提示「说『继续』可接上」。

## 2. 三组对照（只动两个旋钮，不改产品代码）

| 组 | `maxSteps` | `compact.yaml`（`ceilingRatio` / `foldToRatio`） | 压缩应落在 | 怎么造 |
|---|---|---|---|---|
| **A 轮内护栏** | 200（缺省，不设） | 0.035 / 0.01（轮首线 21.6k / 6.2k @ W=616k；轮内线 35k / 10k @ 窗口 1M） | 轮内 `onWatermark` + context-guard 折叠（折点锁住）+ 换段 | 一轮内跨线；任务工具输出 ≥ 2000 字符（折得动 → 护栏折叠，不真压） |
| **B 轮间压缩** | 200（缺省，不设） | 0.035 / 0.01（同 A） | 轮间 `diy.chat.compact`（keepTurns 0 / 不摘要） | 每轮结束（任务未完成）直接调 `chat.compact` → 再发「继续」开下一轮 |
| **C 无压缩（对照，可选）** | 200 | 0.90 / 0.16（缺省） | — | 轮首线 ≈ 554k / 轮内线 ≈ 900k tokens，测试消息到不了 |

纪律：
- **同一任务、同一模型、同一 prompt**；每格重复 ≥ 2 次，组间交替跑（抗时间漂移）。
- 每次一个**全新数据根 + 新 session/工程目录**，不碰任何老会话（防烧钱 —— 是对拷来的老会话发消息会重放上下文）。
- 模型优先用 `free` 后缀（cost 0）；否则只能用允许清单里的 `deepseek-v4.1-flash`
  （见 `docs/model-testing.md`）。实跑前看 `models.list` 拿当前可用的 modelKey。

## 3. 任务（确定性验收，可复跑）

装置自带四个任务（都写成一个临时工程目录，checker 是纯函数，exit 0 = 过）：

- **T0 `mid-read`**（2027-01-01 口径主任务：≤ 256KB）：`big/` 下 16 个文件 × 110 行（每文件 12,113 字节，总 193,808 字节 ≈ 189KB），
  每 50 行一个 `needle`（j=50/100，2 个/文件 → 总 32）；逐个用 `read` 读 → 数 `needle` 总数写进 `answer.txt`。
  单文件 ~12KB（≥ `minCollapsibleChars` 2000 字符 → 折得动），总量 ~48k tokens → 过轮内线（35k）约在第 11–12 个文件。
- **T1 `file-hunt`**（便宜 / 快）：目录里 16 个小文件（每文件 ~200 字节），其中某个文件含标记 `[[TARGET]]`；
  要求 agent 找到它并把所在文件名写进 `answer.txt`。步数 ~12–20，每步 token 增量小（工具输出都 < 2000 字符 → 折不动）。
- **T2 `code-fix`**（真实）：一个小 TS 工程带 3 个 bug（测试红）→ 修到 `node --test` / 自带的 checker 全绿。
- **T3 `big-read`**（超口径，留作对照）：16 个 ~165KB 文件（~2.6MB），数 `needle`=48。

## 4. 观测（每步 / 每次压缩都从 DB 取，不靠人眼）

- 每步：`agent_turn_requests`（`input_tokens` / `cache_read_tokens` / `output_tokens` / `cost` / `at` / `started_at`）
- 压缩事件：`agent_context_compactions`（`reason` / `dropped` / `before_tokens` / `after_tokens`，按 run 过滤）
- 轮 / 步：`chat_entries`（turn / step）
- 完成度：checker（exit 0 = pass）
- 原始记录：每次 run 落 `result.json`（指标 + 事件 + 摘要）

## 5. 指标与判定

| 指标 | 取法 |
|---|---|
| 完成度 | checker pass / fail；未完成时到第几轮停 |
| 轮数 / 总步数 | chat_entries + requests 计数 |
| 压缩次数（按 reason 分） | `agent_context_compactions` 按 reason 分组计数 + 触发在第几轮第几步 |
| 总 cost / 缓存命中率 | 汇总 `agent_turn_requests` |
| 「受损」观察 | 压缩后是否出现了重复工具调用 / 重读同一文件 / 回退又重做 / 目标跑偏（从 transcript 摘要与工具调用计数看） |

判定：
- A vs B 在 完成度 / 步数 / cost 的差异超过重复之间的噪声 → 给结论；否则写「差异不显著」。
- 结论写进 `docs/compact-turn-mode-experiment.md`（报告），回 #272 bot。

## 6. 装置用法（`scripts/exp-compact-turn.mts`）

```bash
# 单格（不花钱的干跑：用 --dry 只生成数据根 / 工作目录，不起实例）
npx tsx scripts/exp-compact-turn.mts --group A --task mid-read --repeat 1 --dry

# 真跑（先小规模）
npx tsx scripts/exp-compact-turn.mts --group A --task mid-read --repeat 2 --model <modelKey>
npx tsx scripts/exp-compact-turn.mts --group B --task mid-read --repeat 2 --model <modelKey>

# 汇总
npx tsx scripts/exp-compact-turn.mts --summarize <outDir>
```

`--ceiling R` / `--fold-to R` / `--max-steps N` 可覆盖组配置（默认：A/B = 0.035 / 0.01；C = 0.90 / 0.16）。

装置做四件事：
1. 建隔离数据根 `run/diy/exp-compact/<runId>/home`（从 `~/.diy/model` 拷配置，不写生产）；写 `bot/compact/compact.yaml`（ceilingRatio / foldToRatio / keepTurns）。
2. `resolveConfig({ overrides: { home, maxSteps } })` → `createDiyApp`（与 `apps/diy/tests/*` 同一入口）。
3. 先发一轮 prelude（垫旧历史）→ `diy.projects.create`（dir = 任务工程目录）→ `diy.chat.send` 发 prompt（human）→ `diy.wait.idle` 等静默；
   每轮结尾 checker 未过 → 轮间组调 `diy.chat.compact`（keepTurns 0 / 不摘要）再发「继续」；其它组只在 max-steps 掐停时「继续」，直到过或到 `--max-turns`。
4. 落 `result.json`（checker / 轮数 / 步数 / 压缩事件 / cost / 原始请求行）。

## 7. 风险 / 边界

- **每步缓存前缀**：压缩 = 换段，压缩后缓存前缀必然失效（cost 会跳）—— 这正是对比要看的一部分，不做干预。
- **模型采样不可控**：同一模型同 prompt 重复若干次取分布，不在 n=1 上做结论。
- **上下文窗口**：`windowTokens` 未知（模型目录缺 `contextWindow`）⇒ 永不触发压缩 —— 实跑前先确认模型有 `limit`。
- **任务本身太简单**：若 `mid-read` 不到轮内线（35k tokens）= 1M 窗口 × 0.035，可用 `--ceiling` 调低（或换小窗口模型）—— 实跑前先校准。
