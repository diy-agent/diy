import type { Migration } from './types.js';

/**
 * 一个 run 只有一个 bot：`flow_runs.bots`（阶段 → bot 的映射）→ `bot_id`（单值）。
 *
 * ## 为什么
 *
 * 2026-12-11 用户裁：「彻底把多 bot room 去掉，先统一为单 bot session，再修 flow」。
 *
 * 映射是「一个节点一个 bot」时代的产物（u198 之前）。之后的 spec 默认 `use: owner`，
 * 每个阶段的映射值都指向**同一个** bot —— 生产实测 12 条 run 里 11 条整张映射只有一个值，
 * 唯一两个值的那条是刚建的实验 run。所以「谁在跑这一阶段」这层信息本来就不存在，
 * 存成映射只是让「阶段 bot」这个概念继续活着（并且让取消 run 时把状态写到别人身上）。
 *
 * ## 怎么搬
 *
 * 1. 加列 `bot_id`；老映射折叠成**一个** id（取映射里出现最多的值；映射空 → 退回归属领域
 *    `owner_id`，因为一房一 bot 之后 bot id 就是领域 id）。
 * 2. `flow-stage` 的 bot 行**软删**（它们只服务旧口径；一房一 bot 之后没人会再用它们）。
 * 3. 删掉 `bots` 列。
 *
 * 判据：`flow_runs` 没有 `bots` 列、每条 run 的 `bot_id` 非空；`listBots()` 里看不到
 * `flow-stage`；起 run / 推进 / 取消的行为与搬家前一致（测试全绿）。
 */
export const migration: Migration = {
    id: 'flow-single-bot',
    title: '一个 run 一个 bot：flow_runs.bots → bot_id',
    plan: {
        from: '`flow_runs.bots`（阶段 → bot 的 JSON 映射）',
        to: '`flow_runs.bot_id`（单值；阶段只是同一个 bot 的不同提示词）',
        note: '老映射折叠成出现最多的那个 id；`flow-stage` 的 bot 软删（只服务旧口径）',
        detail: (rt): string => {
            if (!rt.hasTable('flow_runs')) return '没有 flow_runs';
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM flow_runs').get() as { n: number };
            return `${String(row.n)} 条 run 要折叠成单 bot`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('flow_runs')) return true;
        const cols = rt.columns('flow_runs');
        return !cols.has('bots') && cols.has('bot_id');
    },
    up: (rt): void => {
        if (!rt.hasTable('flow_runs')) return;
        const cols = rt.columns('flow_runs');
        rt.transaction(() => {
            if (!cols.has('bot_id')) {
                rt.db.exec("ALTER TABLE flow_runs ADD COLUMN bot_id TEXT NOT NULL DEFAULT ''");
            }
            const rows = rt.db
                .prepare(
                    cols.has('bots')
                        ? "SELECT id, bots, owner_id FROM flow_runs"
                        : "SELECT id, NULL AS bots, owner_id FROM flow_runs",
                )
                .all() as Array<{ id: string; bots: string | null; owner_id: string }>;
            const update = rt.db.prepare('UPDATE flow_runs SET bot_id = ? WHERE id = ?');
            let filled = 0;
            for (const row of rows) {
                let picked = '';
                if (row.bots !== null) {
                    try {
                        const parsed = JSON.parse(row.bots) as Record<string, string>;
                        // 出现最多的那个值（映射本来就只有一两个 key，线性扫足够）
                        const counts = new Map<string, number>();
                        for (const value of Object.values(parsed)) {
                            if (typeof value !== 'string' || value === '') continue;
                            counts.set(value, (counts.get(value) ?? 0) + 1);
                        }
                        picked = [...counts.entries()].sort((left, right) => right[1] - left[1])[0]?.[0] ?? '';
                    } catch {
                        picked = '';
                    }
                }
                // 映射空 → 退回归属领域：一房一 bot 之后 bot id 就是领域 id（u238）
                const botId = picked === '' ? row.owner_id : picked;
                if (botId !== '') {
                    update.run(botId, row.id);
                    filled += 1;
                }
            }
            // 阶段 bot 只服务旧口径：软删（保留行，历史 run 仍能引用到名字 / 颜色）
            if (rt.hasTable('bots')) {
                rt.db.exec("UPDATE bots SET deleted_at = COALESCE(deleted_at, 0) WHERE type = 'flow-stage'");
            }
            if (cols.has('bots')) rt.db.exec('ALTER TABLE flow_runs DROP COLUMN bots');
            rt.log(`flow-single-bot：${String(filled)} 条 run 折叠成单 bot；flow-stage bot 已软删`);
        });
    },
};
