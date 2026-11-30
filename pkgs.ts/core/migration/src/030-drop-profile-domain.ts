import type { Migration } from './types.js';

/**
 * 删掉 `bot_profiles` 上错位的 `domain_type` / `domain_id`（2026-11-29）。
 *
 * 这两列是 2026-11-26「per-task bot」那轮加的，想法是给角色标归属。但 profile 是
 * **出生模板** —— 一个「任务助手」要服务全部任务，`domain_id` 只能填一个值，所以：
 *
 *   · 生产实测 **7 行全空**（不是「还没填」，是结构上填不了）
 *   · 028 已经把归属搬到 `bots` 表（`domain_type` / `domain_id` + 唯一索引），
 *     029 让 `botId` 真正落到实例 id 上
 *
 * 现在这两列没有任何读方（`toRole` 读过但没人写值，upsert 只是透传 null），留着只会
 * 让后来的人以为「角色也能有归属」，再往上面加逻辑。
 *
 * **不动 `persona_ref`**：那是另一件事（人设代码贡献点），不是这次的错位。
 *
 * 幂等：列不存在就跳过（新库建表语句里已经没有了）。
 */
export const migration: Migration = {
    id: 'drop-profile-domain',
    title: '删列：bot_profiles.domain_type / domain_id（归属已搬到 bots）',
    plan: {
        from: 'bot_profiles 带 domain_type / domain_id（错位在模板上，全空）',
        to: '只有 bots 表有 domain 归属',
        note: '一个模板服务多个任务，这两列结构上填不了',
        rows: (rt) => {
            if (!rt.hasTable('bot_profiles')) return -1;
            // **列已经没了就等于本迁移跑过**（`done()` 同判据）。不先判就会炸：
            // `plan.rows` 在**每次**进迁移页时都会被调（不管这条记没记账），
            // 而迁移跑完后列已经不在了 —— 只要库里还有别的 pending 迁移，这里就
            // `no such column: domain_type`，整个迁移页变成「读不到库」。
            // 实测：拷一份生产库（30 条已迁）+ 代码新增 031~033 → 一点就开始报。
            const columns = rt.columns('bot_profiles');
            if (!columns.has('domain_type') && !columns.has('domain_id')) return 0;
            // 有值的有几行（预期 0）—— 迁移页据此告诉人「删的是空列」
            const row = rt.db
                .prepare('SELECT COUNT(*) AS n FROM bot_profiles WHERE domain_id IS NOT NULL OR domain_type IS NOT NULL')
                .get() as { n: number };
            return row.n;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('bot_profiles')) return true;
        return !rt.columns('bot_profiles').has('domain_type') && !rt.columns('bot_profiles').has('domain_id');
    },
    up: (rt) => {
        if (!rt.hasTable('bot_profiles')) return;
        const columns = rt.columns('bot_profiles');
        // 有值的先报一句：真删了这些人就找不回来了（预期永远是 0，写出来是为了「万一」）
        if (columns.has('domain_id')) {
            const row = rt.db
                .prepare('SELECT COUNT(*) AS n FROM bot_profiles WHERE domain_id IS NOT NULL')
                .get() as { n: number };
            if (row.n > 0) rt.log(`注意：${String(row.n)} 条 profile 带 domain_id，删列后归属只剩 bots 表那份`);
        }
        for (const column of ['domain_type', 'domain_id']) {
            if (!columns.has(column)) continue;
            try {
                rt.db.exec(`ALTER TABLE bot_profiles DROP COLUMN ${column}`);
            } catch (error) {
                // 老 SQLite（< 3.35）不支持 DROP COLUMN：宁可报错显式失败，也不静默留一列
                throw new Error(`删列失败 ${column}：${(error as Error).message}`);
            }
        }
        rt.log('bot_profiles：domain 两列已删除（归属只在 bots 表）');
    },
};
