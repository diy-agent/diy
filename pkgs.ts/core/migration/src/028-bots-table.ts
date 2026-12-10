import type { Migration } from './types.js';

/**
 * 建 `bots` 表 + 给每个领域对象补建自己的 bot（2026-11-29 确认稿的第一刀）。
 *
 * 为什么必须独立成表：`domain_type` / `domain_id` 原先挂在 `bot_profiles` 上，而
 * profile 是**出生模板**（一个「任务助手」服务全部任务）。一个模板只能填一个 domain_id ——
 * 所以那两列在生产里**永远只能是 NULL**（实测 7 行全空）。归属属于「实例」，不属于「模板」。
 *
 * 本迁移只做「建表 + 补数据」，**不动任何历史消息**：
 * 老消息的 `author.id` 记的是当时的 bot，这里既不重写也不迁移 —— 历史上是谁就是谁。
 * 删列（`bot_profiles.domain_*`）不在这一条里，等新路径跑通再单独删。
 *
 * `id` 用 `bot-<domain id>`：领域 id 本身就是房间 id（`task-mwlxxv3u` / `proj:diy`），
 * 于是「这个 bot 属于哪个房间」一眼可读，不用再查表。
 */
export const migration: Migration = {
    id: 'bots-table',
    title: '建 bots 表：一个领域对象一个 bot',
    plan: {
        from: '没有 bots 表；domain 两列错位在 bot_profiles 上（全空）',
        to: 'bots：每个 task/project 一行 + 1 行全局助手',
        note: '归属从模板搬到实例；历史消息一个字不改',
        rows: (rt) => {
            if (!rt.hasTable('entities')) return -1;
            const row = rt.db
                .prepare("SELECT COUNT(*) AS n FROM entities WHERE type IN ('task','project')")
                .get() as { n: number };
            return row.n;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('bots')) return false;
        if (!rt.hasTable('entities')) return true;
        /*
         * u238（079 `bot-parent`）之后 `domain_type` 没了 —— 这一条的老判据查不了列，
         * 而语义上早就完成了（bot 行现在由主键就是领域 id 保证）。不先判列，每次
         * 启动调 done() 都会抛 `no such column: b.domain_type`（migrationPlan 的回归用例抓着）。
         */
        if (!rt.columns('bots').has('domain_type')) return true;
        // 判据与 up 一致：每个领域对象都有自己那一行，且全局助手在
        const row = rt.db
            .prepare(
                `SELECT COUNT(*) AS n FROM entities e
                 WHERE e.type IN ('task','project')
                   AND NOT EXISTS (SELECT 1 FROM bots b WHERE b.domain_type = e.type AND b.domain_id = e.id)`,
            )
            .get() as { n: number };
        const global = rt.db.prepare("SELECT COUNT(*) AS n FROM bots WHERE domain_type = 'global'").get() as {
            n: number;
        };
        return row.n === 0 && global.n >= 1;
    },
    up: (rt) => {
        rt.db.exec(`
            CREATE TABLE IF NOT EXISTS bots (
                id          TEXT PRIMARY KEY,
                -- 出生模板：决定这个 bot 长什么样（人设 / 颜色 / 默认模型）
                profile_id  TEXT NOT NULL,
                -- 归属：task / project / global。global 的 domain_id 为 NULL
                domain_type TEXT NOT NULL,
                domain_id   TEXT,
                created_at  INTEGER NOT NULL
            );
            -- 一个领域对象只能有一个 bot（NULL 在 SQLite 的 UNIQUE 里互不相等，
            -- 所以多行 global 拦不住 —— 由下面 done() 的 global 判据兜住）
            CREATE UNIQUE INDEX IF NOT EXISTS bots_domain ON bots(domain_type, domain_id);
            CREATE INDEX IF NOT EXISTS bots_profile ON bots(profile_id);
        `);
        if (!rt.hasTable('entities') || !rt.hasTable('bot_profiles')) return;

        // 每种类型的「出生模板」：优先 primary，否则建得最早的（与 membersOfType 的旧口径一致）
        const templateOf = (type: string): string | undefined => {
            // 老库有 primary_flag（用它优先），新库建表就没有了 —— 按列存在与否选排序键
            const orderBy = rt.columns('bot_profiles').has('primary_flag')
                ? 'primary_flag DESC, created_at ASC'
                : 'created_at ASC';
            const row = rt.db
                .prepare(`SELECT id FROM bot_profiles WHERE type = ? ORDER BY ${orderBy} LIMIT 1`)
                .get(type) as { id: string } | undefined;
            return row?.id;
        };

        const now = Date.now();
        const insert = rt.db.prepare(
            'INSERT OR IGNORE INTO bots (id, profile_id, domain_type, domain_id, created_at) VALUES (?,?,?,?,?)',
        );

        // 1) 全局助手：没有领域归属，可以出现在任何房间。用 task 模板（历史上一直是它在干活）
        const globalProfile = templateOf('task') ?? templateOf('project');
        if (globalProfile !== undefined) insert.run('bot-global', globalProfile, 'global', null, now);

        // 2) 每个 task / project 各建一个自己的 bot
        const domains = rt.db
            .prepare("SELECT id, type FROM entities WHERE type IN ('task','project') ORDER BY type, id")
            .all() as Array<{ id: string; type: string }>;
        let created = 0;
        for (const domain of domains) {
            const profile = templateOf(domain.type);
            if (profile === undefined) continue; // 该类型还没有模板：跳过，done() 会把它算作未完成
            void insert.run(`bot-${domain.id}`, profile, domain.type, domain.id, now);
            created += 1;
        }
        rt.log(`bots：${String(created)} 个领域 bot + 1 个全局助手`);
    },
};
