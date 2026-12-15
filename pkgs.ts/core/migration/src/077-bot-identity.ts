import type { Migration } from './types.js';

/**
 * bot 补身份行 + 外键（2026-12-10，u235 步 E）。
 *
 * ## 为什么
 *
 * 用户 2026-12-10 定下的方向是「**领域就是 bot**」：bot 是各领域类型的父类型，
 * `tasks` / `projects` / `flow_runs` 是它的子类型；会话的第一公民是**归属**（「这个会话在跟哪件事」）。
 *
 * 但库里还差半步：`entities` 已经是事实上的父表（tasks / projects 都 `REFERENCES entities(id)`），
 * 而 `bots` 是**平行的第二张父表** —— 实测生产 83 个 bot **一个都没有 entities 行**，
 * 于是「一个领域 = 一个可对话主体」在库里没有任何一行身份来保证；另外还有 3 个 bot 的
 * `domain_id` 指向**已经不存在的 task**（就是「会话找不到自己属于谁」的现成实例）。
 *
 * ## 做什么
 *
 * 1. 每个 bot 补一行 `entities(id, type, created_at)`（`type = 'bot'`）——
 *    从此 `events.subject` 可以挂到 bot 上，会话也有一条可被引用的身份。
 * 2. `bots.id` 收紧成 `REFERENCES entities(id) ON DELETE CASCADE`（SQLite 只能重建表）。
 * 3. 归属已不存在的 bot 打上 `deleted_at`（不删：会话历史还按 botId 索引，行留着才接得回）。
 *
 * 判据：18 KB 的 `bots` 表、83 行，重建一次几十毫秒；重建后
 * `bots` 的行数不变、`bots_domain` 唯一索引仍在、`ensureBot` 的新行也带身份行。
 */
export const migration: Migration = {
    id: 'bot-identity',
    title: 'bot 补身份行 + bots.id 外键到 entities（领域就是 bot）',
    plan: {
        from: 'bots 是平行的第二张父表：行没有 entities 身份，删实体也不牵连它',
        to: '`bots.id REFERENCES entities(id) ON DELETE CASCADE`；每个 bot 都有一行身份',
        note: '重建 bots 表；归属已不存在的 bot 打 deleted_at（不删行）',
        detail: (rt): string => {
            if (!rt.hasTable('bots')) return '这个库没有 bots';
            // 079 之后没有 domain_id（bot id 就是领域 id），这条统计无从查起
            if (!rt.columns('bots').has('domain_id')) return 'bots 已经是新形状（id = 领域 id）';
            // 2026-12-16（#11）：114 把 domain_id 加回来了（含义换成「归属」，id 独立）——
            // 身份表已退役的库上这条统计无从查起，直接说清
            if (!rt.hasTable('entities')) return '没有 entities 表（身份表已退役）';
            const total = rt.db.prepare('SELECT COUNT(*) AS n FROM bots').get() as { n: number };
            const noIdentity = rt.db
                .prepare('SELECT COUNT(*) AS n FROM bots b WHERE NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = b.id)')
                .get() as { n: number };
            const dangling = rt.db
                .prepare(
                    'SELECT COUNT(*) AS n FROM bots WHERE domain_id IS NOT NULL ' +
                        'AND NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = bots.domain_id)',
                )
                .get() as { n: number };
            return `${String(total.n)} 个 bot：${String(noIdentity.n)} 个要补身份行，${String(dangling.n)} 个归属已不存在`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('bots')) return true;
        const row = rt.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='bots'").get() as
            | { sql: string | null }
            | undefined;
        if (row?.sql === null || row?.sql === undefined) return false;
        if (!row.sql.includes('REFERENCES entities')) return false;
        const missing = rt.db
            .prepare('SELECT COUNT(*) AS n FROM bots b WHERE NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = b.id)')
            .get() as { n: number };
        return Number(missing.n) === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('bots')) return;
        rt.transaction(() => {
            // ① 身份行：老库 83 个 bot 一个都没有；新库从这里起补齐
            const added = rt.db
                .prepare(
                    "INSERT OR IGNORE INTO entities (id, type, created_at) SELECT id, 'bot', created_at FROM bots",
                )
                .run();
            /*
             * ② 归属已不存在的 bot：**不删行**，打 `deleted_at`。
             *
             * 它的会话文件仍然按 botId 索引 —— 删了行就等于把历史断了；
             * 而留一个活的它，会在 @ 列表里出现一个点不出任何东西的席位。
             */
            const dangling = rt.db
                .prepare(
                    'UPDATE bots SET deleted_at = ? WHERE deleted_at IS NULL AND domain_id IS NOT NULL ' +
                        'AND NOT EXISTS (SELECT 1 FROM entities e WHERE e.id = bots.domain_id)',
                )
                .run(Date.now());
            // ③ 重建表：`id` 收紧成外键（SQLite 只能「建新表 → 拷 → 换名」）
            rt.db.exec(`
                CREATE TABLE bots_new (
                    id               TEXT PRIMARY KEY REFERENCES entities(id) ON DELETE CASCADE,
                    domain_type      TEXT NOT NULL,
                    domain_id        TEXT,
                    created_at       INTEGER NOT NULL,
                    model_key        TEXT,
                    deleted_at       INTEGER,
                    color            TEXT,
                    instructions     TEXT,
                    reasoning_effort TEXT
                );
                INSERT INTO bots_new (id, domain_type, domain_id, created_at, model_key, deleted_at, color, instructions, reasoning_effort)
                    SELECT id, domain_type, domain_id, created_at, model_key, deleted_at, color, instructions, reasoning_effort FROM bots;
                DROP TABLE bots;
                ALTER TABLE bots_new RENAME TO bots;
                CREATE UNIQUE INDEX IF NOT EXISTS bots_domain ON bots(domain_type, domain_id);
            `);
            rt.log(
                `bots：补 ${String(added.changes)} 行身份；归属已不存在被打上 deleted_at 的 ${String(dangling.changes)} 个；` +
                    '表已重建（id 外键到 entities）',
            );
        });
    },
};
