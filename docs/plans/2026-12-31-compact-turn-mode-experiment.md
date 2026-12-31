# 实验：轮内压缩 vs 轮间压缩对后续任务执行的影响（#272 u7）

> 状态：方案（草稿，未实跑）。装置：`scripts/exp-compact-turn.mts`。
> 出处：Work #315（cops，2026-12-31 从 dev 收回）；原需求 #272 u7。

## 0. 要回答的三个问题

1. **轮内压缩是否损害执行** —— 在轮中途（一个 turn 的 steps 之间）压缩并换段，会不会丢目标、丢状态、
   重复劳动，导致完成度下降 / 步数暴涨 / 花费上升？
2. **跨轮是否真实「逻辑完整单元」** —— 把一轮在步数上限处掐断、下一轮发「继续」接上，
   模型接得上吗（不重复、不忘记做完的）？
3. **能否人为缩短单轮步数改多轮执行** —— 用 `--max-steps` 小值 + 多轮「继续」把压缩推到轮首触发
   （轮间），能否替代轮内压缩，代价（轮数 / 总步数 / 花费）是什么？

## 1. 机制真源（代码里实际怎么触发）

| 触发点 | 代码 | reason / 条件 |
|---|---|---|
| 轮首水位 | `pkgs.ts/agent/agent/src/turn-engine.ts` `runTurn` 开头（`this.compact({ origin: 'auto' })`） | `轮首水位到触发线`：开轮时估算 ≥ 触发线就压 |
| 轮内水位 | `turn-engine.ts` `onWatermark`（每步） | `轮内水位超线（context-guard 折不动 → 真压一次）`：某一步要发的上下文超线，且 `context-guard` **折不动**（没有 ≥ 2000 字符的可折叠工具输出，`MIN_COLLAPSIBLE_CHARS = 2000`）才真压；折得动时只折叠**当步视图**、不改 transcript |
| 超窗 | `turn-engine.ts`（provider 回 overflow 后） | 强制压缩再重试 |
| 前缀预检未过 | `turn-engine.ts` | 换段 + 重发 |
| 缓存过期 | `turn-engine.ts` 轮首 | `idle ≥ TTL 且总量 ≥ 100k`（`CACHE_COMPACT_MIN_TOKENS`） |

**触发线**：`effectiveTriggerTokensOf(windowTokens, triggerTokens)` = `min(W − max(10%W, 16k), compact.json.triggerTokens)`。
`compact.json` 在数据根（`<home>/compact.json`，字段 `triggerTokens` / `keepTurns`），启动时读一次。

**步数上限**：`--max-steps`（`config.maxSteps` 覆盖，内核缺省 200）。到顶收尾 `max-steps`，页脚提示「说『继续』可接上」。

## 2. 三组对照（只动两个旋钮，不改产品代码）

| 组 | `maxSteps` | `compact.json.triggerTokens` | 压缩应落在 | 怎么造 |
|---|---|---|---|---|
| **A 轮内压缩** | 200（缺省，不设） | 低（约 25k–40k，实跑前按任务校准） | 轮内 `onWatermark` | 一轮内跨线；任务工具输出都 < 2000 字符（折不动 → 必走真压） |
| **B 轮间压缩** | 小值（5，实跑前校准） | 与 A 同一线 | 轮首 | 每轮 ≤ 5 步的增量不到线 → 轮尾 `max-steps` 掐停 → 自动发「继续」→ 轮首越线压缩 |
| **C 无压缩（对照，可选）** | 200 | 700000（够不着） | — | 无压缩基线 |

纪律：
- **同一任务、同一模型、同一 prompt**；每格重复 ≥ 2 次，组间交替跑（抗时间漂移）。
- 每次一个**全新数据根 + 新 session/工程目录**，不碰任何老会话（防烧钱 —— 是对拷来的老会话发消息会重放上下文）。
- 模型优先用 `free` 后缀（cost 0）；否则只能用允许清单里的 `deepseek-v4.1-flash`
  （见 `docs/model-testing.md`）。实跑前看 `models.list` 拿当前可用的 modelKey。

## 3. 任务（确定性验收，可复跑）

装置自带两个任务（都写成一个临时工程目录，checker 是纯函数，exit 0 = 过）：

- **T1 `file-hunt`**（便宜 / 快）：目录里 12 个小文件（每文件 ~200 字节），其中某个文件含标记 `[[TARGET]]`；
  要求 agent 找到它并把所在文件名写进 `answer.txt`。步数 ~12–20，每步 token 增量小 → 适合精确校准触发线。
- **T2 `code-fix`**（真实）：一个小 TS 工程带 3 个 bug（测试红）→ 修到 `node --test` / 自带的 checker 全绿。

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
npx tsx scripts/exp-compact-turn.mts --group A --task file-hunt --repeat 1 --dry

# 真跑（先小规模）
npx tsx scripts/exp-compact-turn.mts --group A --task file-hunt --repeat 2 --model <modelKey>
npx tsx scripts/exp-compact-turn.mts --group B --task file-hunt --repeat 2 --model <modelKey>

# 汇总
npx tsx scripts/exp-compact-turn.mts --summarize <outDir>
```

装置做四件事：
1. 建隔离数据根 `run/diy/exp-compact/<runId>/home`（从 `~/.diy/model` 拷配置，不写生产）；写 `compact.json`。
2. `resolveConfig({ overrides: { home, maxSteps } })` → `createDiyApp`（与 `apps/diy/tests/*` 同一入口）。
3. `diy.projects.create`（dir = 任务工程目录）→ `diy.chat.send` 发 prompt（human）→ `diy.wait.idle` 等静默；
   本轮结尾 `max-steps` 且 checker 未过 → 自动发「继续」（第 2 轮…），直到过或到 `--max-turns`。
4. 落 `result.json`（checker / 轮数 / 步数 / 压缩事件 / cost / 原始请求行）。

## 7. 风险 / 边界

- **每步缓存前缀**：压缩 = 换段，压缩后缓存前缀必然失效（cost 会跳）—— 这正是对比要看的一部分，不做干预。
- **模型采样不可控**：同一模型同 prompt 重复若干次取分布，不在 n=1 上做结论。
- **上下文窗口**：`windowTokens` 未知（模型目录缺 `contextWindow`）⇒ 永不触发压缩 —— 实跑前先确认模型有 `limit`。
- **任务本身太简单**：若 T1 用不到 20k token，触发线就得压到很小 —— 实跑前先 dry 校准。
