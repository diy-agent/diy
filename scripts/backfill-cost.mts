// 回填历史轮次的金额与计价快照（`turn_settlements.cost / pricing`）。
//
// **默认 dry-run**：只统计、不写库。写库要显式 `--apply`，且建议先备份。
//
// 为什么是「估算」而不是「账」：
//   · 模型只能用「该 bot 现在配的模型」（`bot_profiles.model_key`），历史轮次换过模型就错
//   · 峰谷按 `ended_at` 判（这一点是准的）
// 写进去的 pricing 与实时轮次**同一形状**（不加 estimated 之类的标记）—— 2026-11-30 用户裁：
// 补出来就当是算好的，不单独标「估算」，免得两个口径的账在界面上并存。
//
// ⚠️ 2026-11-30 用户裁（第二道）：**没有 cacheReadTokens 的轮次不算钱**。
// 老 usage 只有 input/output，缓存读会按普通输入价算（偏高，DeepSeek 差一个量级）——
// 这不是「估算不准」，是「口径缺失」，混进统计就是偏差。所以：
//   · 本脚本只补 `usage.cacheReadTokens` 存在的轮；
//   · 存量库里那批无 cache 的轮，cost/pricing 已一并清空（保留 usage，token 数是真的）。
//
// bot_id 两种时代都认：老数据是 profile id（迁移 029 之前），新数据是实例 id `bot-<domain>`。
//
// 幂等：只处理 `cost IS NULL` 的行 —— 跑第二遍不会再动已补的、也不会动新轮次的真账。
//
// 用法：
//   npx tsx scripts/backfill-cost.mts                     # 干跑，打印统计
//   npx tsx scripts/backfill-cost.mts --db ~/.diy2/diy2.db
//   npx tsx scripts/backfill-cost.mts --apply             # 真写（先备份库！）
import { DatabaseSync } from 'node:sqlite';

import { loadCatalog } from '@diy-agent/model-catalog';
import { costOf } from '@diy-agent/llm-provider/cost';
import { priceMultiplierOf } from '@diy-agent/llm-provider/strategies';

function argOf(name: string): string | undefined {
    const index = process.argv.indexOf(name);
    return index >= 0 ? process.argv[index + 1] : undefined;
}

const dbPath = argOf('--db') ?? `${process.env['HOME']}/.diy2/diy2.db`;
const modelHome = argOf('--model-home') ?? `${process.env['HOME']}/.diy2`;
const apply = process.argv.includes('--apply');

const db = new DatabaseSync(dbPath, { readOnly: !apply });

// ── 身份解析：实例 id → profile id；两种都直接查 ───────────────
const profileModel = new Map<string, string>();
const profileType = new Map<string, string>();
for (const row of db.prepare('SELECT id, type, model_key FROM bot_profiles').all() as Array<{
    id: string;
    type: string;
    model_key: string | null;
}>) {
    profileType.set(row.id, row.type);
    if (row.model_key !== null && row.model_key !== '') profileModel.set(row.id, row.model_key);
}
const defaultModel = new Map<string, string>();
for (const row of db.prepare('SELECT type, model_key FROM bot_profile_defaults').all() as Array<{
    type: string;
    model_key: string | null;
}>) {
    if (row.model_key !== null && row.model_key !== '') defaultModel.set(row.type, row.model_key);
}
const botProfile = new Map<string, string>();
for (const row of db.prepare('SELECT id, profile_id FROM bots').all() as Array<{ id: string; profile_id: string }>) {
    botProfile.set(row.id, row.profile_id);
}

function modelKeyOf(botId: string): string | undefined {
    const profileId = botProfile.get(botId) ?? botId;
    return profileModel.get(profileId) ?? defaultModel.get(profileType.get(profileId) ?? '');
}

const catalog = loadCatalog(modelHome);
function entryOf(modelKey: string) {
    const [head, model] = modelKey.split('/');
    const provider = head?.includes('@') ? head.slice(head.indexOf('@') + 1) : head;
    return catalog.find((entry) => entry.providerId === provider && entry.modelId === model);
}

// ── 逐行估算 ──────────────────────────────────────────────
const rows = db
    .prepare(
        `SELECT entity_id, turn_id, bot_id, ended_at, usage
         FROM turn_settlements
         WHERE cost IS NULL AND usage IS NOT NULL
           AND json_extract(usage, '$.cacheReadTokens') IS NOT NULL`,
    )
    .all() as Array<{ entity_id: string; turn_id: string; bot_id: string; ended_at: number; usage: string }>;

const update = apply
    ? db.prepare(
          'UPDATE turn_settlements SET cost = ?, pricing = ? WHERE entity_id = ? AND turn_id = ? AND bot_id = ? AND cost IS NULL',
      )
    : undefined;

let priced = 0;
let skippedNoModel = 0;
let skippedNoPrice = 0;
let total = 0;
const byRoom = new Map<string, { cost: number; turns: number }>();

for (const row of rows) {
    const modelKey = modelKeyOf(row.bot_id);
    const entry = modelKey === undefined ? undefined : entryOf(modelKey);
    if (modelKey === undefined || entry === undefined) {
        skippedNoModel += 1;
        continue;
    }
    if (entry.cost === undefined) {
        skippedNoPrice += 1;
        continue;
    }
    const usage = JSON.parse(row.usage) as {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens?: number;
        cacheWriteTokens?: number;
    };
    const at = new Date(row.ended_at);
    const multiplier = priceMultiplierOf({ providerId: entry.providerId, modelId: entry.modelId }, at);
    const cost = costOf(entry.cost, usage, { providerId: entry.providerId, modelId: entry.modelId, at });
    if (cost === undefined) {
        skippedNoPrice += 1;
        continue;
    }
    const pricing = {
        providerId: entry.providerId,
        modelId: entry.modelId,
        multiplier: {
            factor: multiplier.factor,
            ...(multiplier.label === undefined ? {} : { label: multiplier.label }),
        },
        rates: {
            input: entry.cost.input,
            output: entry.cost.output,
            ...(entry.cost.cacheRead === undefined ? {} : { cacheRead: entry.cost.cacheRead }),
            ...(entry.cost.cacheWrite === undefined ? {} : { cacheWrite: entry.cost.cacheWrite }),
        },
    };
    update?.run(cost, JSON.stringify(pricing), row.entity_id, row.turn_id, row.bot_id);
    total += cost;
    priced += 1;
    const bucket = byRoom.get(row.entity_id) ?? { cost: 0, turns: 0 };
    bucket.cost += cost;
    bucket.turns += 1;
    byRoom.set(row.entity_id, bucket);
}

console.log(`${apply ? '已写库' : '干跑（不写库）'}：${dbPath}`);
console.log(
    `待补：${String(rows.length)} · 可算：${String(priced)} · 拿不到模型：${String(skippedNoModel)} · 无价目：${String(skippedNoPrice)}`,
);
console.log(`估算总额（上界，无缓存折扣）：$${total.toFixed(4)}`);
console.log('按房间（前 10）：');
[...byRoom.entries()]
    .sort((a, b) => b[1].cost - a[1].cost)
    .slice(0, 10)
    .forEach(([room, value]) => console.log(`  ${room}  ${String(value.turns)} 轮  $${value.cost.toFixed(4)}`));
if (!apply) console.log('\n真要写库：先备份 out，再加 --apply');
