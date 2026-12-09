import type { Migration, MigrationRuntime } from './types.js';

/**
 * 删掉「出生模板」（`bot_profiles` / `bot_profile_defaults`），`bots` 扶正成父类（2026-12-09）。
 *
 * ## 为什么
 *
 * 用户 2026-12-09：「去掉 bot_profile 这个概念，每个 bot 就是一个领域实体……用 bot 表来存
 * 公共的 bot 类信息，比如 model，类似面向对象的表继承关系，公共父类是 bot 表」。
 *
 * 实测撑得住这个改动：
 *   · `bot_profiles` 15 行里 **8 行是 `flow-stage` 类型、一个 bot 都不挂**（u219/u220 单 bot 之后死掉）
 *   · 名字**早就不来自 profile** 了 —— `bot-identities.ts::derivedName` 从任务标题 / 项目名派生
 *     （用户 2026-12-02 原话：「bot 本身不应该有 name 字段，name 属于依附的对象」）
 *   · 用户 2026-12-09 再裁：**color / instructions 一并去掉**（设置页「机器人」整段删）
 *
 * **这次只删表、不改行为**（用户 2026-12-09：「先清理掉两张表，上线，其他的下次」）：
 * profile 上的 `model_key` / `color` / `instructions` / `reasoning_effort` 原样搬进 `bots`。
 * 「颜色 / 人格彻底去掉」是下一步，不混在这次里 —— 混在一起就分不清「表没了」和
 * 「行为变了」哪个导致的。
 *
 * ## 做什么（三步，顺序不能反）
 *
 * 1. **搬**：bot 自己没有 `model_key` 时，从它的 profile 抄一份（否则「这个 bot 用哪个模型」
 *    在删表之后就丢了，模型选择会静默回落到全局默认）
 * 2. **重建 `bots`**：去掉 `profile_id` 列（SQLite 不支持 DROP COLUMN 带约束的表，只能重建）
 * 3. **删两张模板表**
 *
 * ## 幂等
 *
 * 判据 = `bots` 上**没有** `profile_id` 列。重建过的库再跑会直接跳过。
 */

/**
 * 把 `room_members.bot_id` 从「出生模板 id」改写成「这个房间自己的 bot id」（2026-12-09）。
 *
 * `mapping` 是重建 `bots` **之前**抓下来的：`profile_id → id` 与 `profile_id\u0000domain_id → id`。
 * 两条规则：
 *   ① 该房间自己有 bot 且它就是那个模板 → 用它（第二把键）
 *   ② 否则取该模板建得最早的 bot（第一把键）
 *   ③ 两把都查不到（模板已无 bot）→ 删掉这条成员：留着就是悬空数据，自检会报 error 拦启动
 *
 * 已经是 bot id 的成员原样不动（`bots` 里查得到就是对的），所以重复跑无害。
 */
function remapRoomMembers(rt: MigrationRuntime, mapping: ReadonlyMap<string, string>): void {
    const members = rt.db.prepare('SELECT entity_id, bot_id FROM room_members').all() as Array<{
        entity_id: string;
        bot_id: string;
    }>;
    if (members.length === 0) return;

    const known = new Set(
        (rt.db.prepare('SELECT id FROM bots').all() as Array<{ id: string }>).map((row) => row.id),
    );
    const move = rt.db.prepare('UPDATE room_members SET bot_id = ? WHERE entity_id = ? AND bot_id = ?');
    const dropOne = rt.db.prepare('DELETE FROM room_members WHERE entity_id = ? AND bot_id = ?');

    let moved = 0;
    let dropped = 0;
    for (const member of members) {
        if (known.has(member.bot_id)) continue; // 已经是 bot id
        const bot = mapping.get(`${member.bot_id}\u0000${member.entity_id}`) ?? mapping.get(member.bot_id);
        if (bot === undefined) {
            dropOne.run(member.entity_id, member.bot_id);
            dropped += 1;
            continue;
        }
        // 目标成员可能已存在（两个模板映射到同一个 bot）：先删再改，避免主键冲突
        dropOne.run(member.entity_id, bot);
        move.run(bot, member.entity_id, member.bot_id);
        moved += 1;
    }
    if (moved > 0 || dropped > 0) {
        rt.log(`room_members：${String(moved)} 条成员改成 bot id，${String(dropped)} 条指向已消失的模板被删`);
    }
}

export const migration: Migration = {
    id: 'drop-bot-profiles',
    title: '删掉出生模板（bot_profiles / bot_profile_defaults），bots 扶正成父类',
    plan: {
        from: 'bots.profile_id → bot_profiles（名字 / 颜色 / 人格 / 模型都靠继承）',
        to: 'bots（id / domain_type / domain_id / model_key / color / instructions / reasoning_effort），模板表消失',
        note: 'profile 上的 model_key / color / instructions / reasoning_effort 先搬到 bot 行；然后删两张表',
        rows: (rt): number => {
            if (!rt.hasTable('bots')) return -1;
            if (!rt.columns('bots').has('profile_id')) return 0;
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM bots').get() as { n: number };
            return Number(row.n);
        },
        detail: (rt): string => {
            if (!rt.hasTable('bots')) return '这个库没有 bots 表';
            if (!rt.columns('bots').has('profile_id')) return 'bots 已经没有 profile_id（已经做过了）';
            const bots = rt.db.prepare('SELECT COUNT(*) AS n FROM bots').get() as { n: number };
            const profiles = rt.hasTable('bot_profiles')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM bot_profiles').get() as { n: number })
                : { n: 0 };
            const inherits = rt.hasTable('bot_profiles')
                ? (rt.db
                      .prepare(
                          `SELECT COUNT(*) AS n FROM bots b JOIN bot_profiles p ON p.id = b.profile_id
                           WHERE b.model_key IS NULL AND p.model_key IS NOT NULL`,
                      )
                      .get() as { n: number })
                : { n: 0 };
            return `${String(bots.n)} 个 bot、${String(profiles.n)} 个模板；其中 ${String(inherits.n)} 个 bot 的模型要从模板搬过来`;
        },
    },
    done: (rt): boolean => {
        // 判据是**列没了**，不是「跑过一次」：从旧备份恢复的库可能又把 profile_id 带回来
        if (!rt.hasTable('bots')) return true;
        return !rt.columns('bots').has('profile_id');
    },
    up: (rt): void => {
        if (!rt.hasTable('bots')) return;
        const cols = rt.columns('bots');

        if (!cols.has('profile_id')) {
            // 列已经没了，但模板表可能还留着（上一步崩在这里）—— 顺手清掉
            rt.db.exec('DROP TABLE IF EXISTS bot_profile_defaults; DROP TABLE IF EXISTS bot_profiles;');
            return;
        }

        // ① 先把 profile 上还有意义的东西搬到 bot 行（顺序：加列 → 搬家 → 重建 → 删表）
        for (const [name, ddl] of [
            ['color', 'TEXT'],
            ['instructions', 'TEXT'],
            ['reasoning_effort', 'TEXT'],
        ] as const) {
            if (!cols.has(name)) rt.db.exec(`ALTER TABLE bots ADD COLUMN ${name} ${ddl}`);
        }

        if (rt.hasTable('bot_profiles')) {
            // 空串与 NULL 同义（没填）：只搬真有的值，别用空值盖掉已有的
            for (const [col, src] of [
                ['model_key', 'model_key'],
                ['color', 'color'],
                ['instructions', 'instructions'],
                ['reasoning_effort', 'reasoning_effort'],
            ] as const) {
                rt.db.exec(`
                    UPDATE bots SET ${col} = (
                        SELECT p.${src} FROM bot_profiles p
                        WHERE p.id = bots.profile_id
                          AND p.${src} IS NOT NULL AND p.${src} <> ''
                    )
                    WHERE (${col} IS NULL OR ${col} = '')
                      AND EXISTS (
                        SELECT 1 FROM bot_profiles p
                        WHERE p.id = bots.profile_id
                          AND p.${src} IS NOT NULL AND p.${src} <> ''
                      );
                `);
            }
        }

        /*
         * ② 之前先把「profile → bot」的映射抓下来（2026-12-09）。
         *
         * 为什么必须提前：重建 `bots` 会把 `profile_id` 列去掉，重建之后再想按它查就查不到了。
         * 而 `room_members` 的改写又不能提前 —— 它要等新 `bots` 就位（否则改成的 id 可能
         * 不在表里）。所以「取映射」和「用映射」分成两步，跨着 ② 放。
         */
        const mapping = new Map<string, string>();
        if (cols.has('profile_id') && rt.hasTable('room_members')) {
            const rows = rt.db
                .prepare(
                    // 同一 profile 在多个房间各有 bot：取建得最早的那行当兜底
                    'SELECT profile_id, id FROM bots WHERE profile_id IS NOT NULL ORDER BY created_at ASC',
                )
                .all() as Array<{ profile_id: string; id: string }>;
            for (const row of rows) if (!mapping.has(row.profile_id)) mapping.set(row.profile_id, row.id);
            // 更精确的「房间自己的那个 bot」：按 (profile, domain_id) 建二重索引
            const own = rt.db
                .prepare(
                    'SELECT profile_id, domain_id, id FROM bots WHERE profile_id IS NOT NULL AND domain_id IS NOT NULL',
                )
                .all() as Array<{ profile_id: string; domain_id: string; id: string }>;
            for (const row of own) mapping.set(`${row.profile_id}\u0000${row.domain_id}`, row.id);
        }

        // ② 重建 bots（去掉 profile_id，其余列原样）
        // 到这里这三列一定是有的（上面刚 ALTER 过）；model_key / deleted_at 由更早的迁移保证
        const list = 'id, domain_type, domain_id, created_at, model_key, deleted_at, color, instructions, reasoning_effort';
        rt.db.exec(`
            CREATE TABLE bots_new (
                id               TEXT PRIMARY KEY,
                domain_type      TEXT NOT NULL,
                domain_id        TEXT,
                created_at       INTEGER NOT NULL,
                model_key        TEXT,
                deleted_at       INTEGER,
                color            TEXT,
                instructions     TEXT,
                reasoning_effort TEXT
            );
            INSERT INTO bots_new (${list}) SELECT ${list} FROM bots;
            DROP TABLE bots;
            ALTER TABLE bots_new RENAME TO bots;
            CREATE UNIQUE INDEX IF NOT EXISTS bots_domain ON bots(domain_type, domain_id);
        `);

        /*
         * ③ 占位模型键清空（2026-12-09）
         *
         * 老库里 `none@none/none` 是「没配模型」的占位值。以前有专门一条迁移清它，但那条
         * 清的是 `bot_profiles.model_key` —— 现在值的落点搬到 `bots` 了，这里补清一遍，
         * 否则界面上会显示成一个「配置好了」的假模型，点发送必失败。
         */
        rt.db.prepare("UPDATE bots SET model_key = NULL WHERE model_key = 'none@none/none'").run();

        /*
         * ③b **把 `room_members.bot_id` 从 profile id 改写成 bot id**（2026-12-09 补，#34 报的缺口）
         *
         * 为什么必须有这一步：029 把 botId 的语义从「profile id」换成「实例 id」，但**只改了
         * `deliveries` 与会话文件名，没改 `room_members`**（它当时的注释里就写着「自检拿
         * room_members.bot_id 去查 bot_profiles → 51 个实例成员被判孤儿」—— 那次修的只是
         * 自检 SQL，成员本身没搬）。于是老库里 `room_members.bot_id = bot_profiles.id`，
         * 这一删模板表就悬空 → `orphan-room-members-bot`（error 级）→ 迁移 worker 回滚，
         * 库根本进不去。
         *
         * 生产没踩到不是「没问题」：实测 064 之前的生产备份 88 条成员全部能对上 `bots` ——
         * 因为成员早被运行时 `setMembers` 重写过，纯属刚好没碰上。而 runbook 要覆盖的
         * 恰恰是「老数据」这种场景。
         *
         * 映射规则：一个 profile 服务该类型的所有房间，而每个房间有自己的 bot
         * （`bots.domain_type + domain_id`）—— 所以按「房间」找，不按「profile 找唯一 bot」。
         *   ① 该房间自己有 bot 且它的 profile 就是成员指的那个 → 用那个 bot
         *   ② 否则该 profile 在 `bots` 里有对应行 → 退而取第一行（同类型、尽量同房间）
         *   ③ 都对不上（profile 已无 bot）→ 删掉这条成员（留着就是悬空数据）
         *
         * ⚠️ 顺序：必须在 ② 重建 `bots` **之后**（那时 `bots` 已经没有 `profile_id` 列，
         * 所以要在重建**之前**把「profile → bot」的映射先存下来）。见下面的临时表。
         */
        if (rt.hasTable('room_members') && mapping.size > 0) remapRoomMembers(rt, mapping);

        // ④ 模板表消失
        rt.db.exec('DROP TABLE IF EXISTS bot_profile_defaults; DROP TABLE IF EXISTS bot_profiles;');
    },
};
