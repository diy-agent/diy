# 生产库历史轮次补齐花费（数据重构记录，2026-11-30）

> 状态：定稿（已执行并验证；回去重做照「步骤 / 回滚」走）

> 前置：花费计量（`turn_settlements.cost / pricing`）随 PR #699 合入 main。生产库当时停在 30 条迁移，
> 历史轮次只有 `usage`（tokens），没有金额。本文记录把它按规范补齐：**备份 → 演练 → 执行 → 验证**。

## 结论（先看这个）

| 项 | 值 |
|---|---|
| 待补轮次（有 usage） | 315 |
| 实际补上 | **315**（拿不到模型 0 / 无价目 0） |
| 补齐时总额 | **$276.66**（回填那一刻；之后新轮次继续累加真账） |
| 迁移 | 33 条，含 `turn-cost` / `turn-pricing` / `turn-settlements` |
| 备份 | `~/.diy2/backup/diy2.db.online-20261130-150543`（sha256 `5ad8e894…`） |

## 口径（用户裁，2026-11-30）

- **只补有 usage 的轮次**；没 usage 的保持 NULL（界面显示「—」）。
- 补出来的记录**与实时轮次同一形状**：不加 `estimated` 之类标记，就当是算好的。
- 币种 USD（models.dev 原生），不换汇。

### 第二道裁决（2026-11-30 下午，清库）

用户裁：**没有 cacheReadTokens 的轮次不算钱** —— 老采集无缓存桶，缓存读按 input 价算偏高一个量级，混进统计就是偏差（不是「估算不准」，是口径缺失）。

执行：`UPDATE turn_settlements SET cost=NULL, pricing=NULL WHERE cost IS NOT NULL AND json_extract(usage,'$.cacheReadTokens') IS NULL` → **315 行**清空（备份 `~/.diy2/backup/diy2.db.online-20261130-162345`，sha256 `1d6a7f14…`）。usage 保留（token 是真的）。

回填脚本同步收口：只补 `usage.cacheReadTokens` 存在的轮（否则再跑一遍又会把无 cache 的轮填回高价）。清库后 `diy2 usage summary` 的 total = **$1.9173 / 11 轮有价 / 359 轮无价**。

## 已知失真（补出来的数与真实花费的差距来源）

1. **缓存桶缺失**：老 usage 只有 `inputTokens / outputTokens`（0/315 轮有 `cacheReadTokens`），
   缓存读按普通输入价算 → **偏高**（DeepSeek 缓存命中价约 1/10）。
2. **模型取值**：只能用「该 bot 现在配的模型」（`bot_profiles.model_key`），历史轮次换过模型就错。
3. 峰谷倍率按 `ended_at` 判 —— 这一点是准的。
4. **（第二道裁决后已处理）** 无 cacheReadTokens 的轮不再算钱 —— 上面第 1 条那个偏差从此不进统计，只留 token。

## 步骤

### 1. 备份（含可恢复性验证）

- 在线快照：`sqlite3 ~/.diy2/diy2.db ".backup '~/.diy2/backup/diy2.db.online-<ts>'"`。
  ⚠️ 实例在跑时 **不能用 `cp`**（journal_mode=delete，可能拿到撕裂快照）——第一版用了 cp，
  虽然 `integrity_check` 过了，仍改成在线备份重做了一份。
- 验证：`pragma integrity_check` = ok；`turn_facts` 行数 358；sha256 记录在案。

### 2. 副本演练

- 副本 = 在线备份的拷贝（`/tmp/rehearsal49/diy2.db`）。
- 跑迁移：`openStore(copy)` → 33 条迁移、`turn_settlements` 列齐全、自检只剩既存 `orphan-entity-items×5`。
- 跑回填：`scripts/backfill-cost.mts --db <copy> --apply` → 315/315，`sum(cost)=276.656244`。
- 幂等：再跑一次 → 「待补 0」。
- 手算抽核：`6737500×0.15 + 4926×0.6 = 1.0135806`，×2（峰段）= `2.0271612`，与库中 `cost` 一致。

### 3. 生产执行

1. **先把应用侧更新到新代码**（这一步顺序踩过坑，见下）。
2. 迁移：`openStore(~/.diy2/diy2.db)` → 33 条，`turn_facts` → `turn_settlements`。
3. 回填：`scripts/backfill-cost.mts --apply` → 315 行写入。

⚠️ **踩坑**：先迁移了库、后重启应用 —— 生产实例当时跑的是 11:58 的旧产物（代码里只有 `turn_facts`），
迁移后那段时间它每轮收尾都会写不存在的表。正确顺序是**先上代码 / 先重启，或停机迁移**。
事后处理：重建 `apps/diy2/build/prod`（provider dist 也要重建，否则 `priceMultiplierOf` 缺导出）+ 重启生产实例。

### 4. 验证

- 台账：`schema_migrations` 含 `turn-cost / turn-pricing / turn-settlements`（33 条）。
- 行数：`turn_settlements` 360 行（回填 315 + 重启后新轮次），`cost` 非空 317，`sum(cost)` 在涨（新轮次真账）。
- 本房间（`01a22813…`）13 轮全部有金额，合计 `$31.5562`。
- 抽查：带 `cacheReadTokens` 的较新行也按 cache 价正确算（`0.14090377` / 峰段 ×2）。

## 回滚

```bash
# 停实例
diy2 stop --home ~/.diy2
# 还原备份（在线快照）
cp ~/.diy2/backup/diy2.db.online-20261130-150543 ~/.diy2/diy2.db
# 起实例（会用旧 schema 跑 30 条迁移的库）
diy2 web
```
注意：回滚后**必须**同时把应用退回旧产物（否则新代码读 `turn_settlements` 又会找不到表）。

## 工具

`scripts/backfill-cost.mts` —— 默认 dry-run，`--apply` 才写；只动 `cost IS NULL` 的行；
bot_id **两种时代都认**（老 profile id + 新 `bot-<domain>`，只认一种会把 284 行误判成「拿不到模型」）。
