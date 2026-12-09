import type { Migration } from './types.js';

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

        // ④ 模板表消失
        rt.db.exec('DROP TABLE IF EXISTS bot_profile_defaults; DROP TABLE IF EXISTS bot_profiles;');
    },
};
