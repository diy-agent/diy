import type { Migration } from './types.js';

/**
 * 删掉「主 / 次」与「人设代码贡献点」两组遗留列（2026-11-30）。
 *
 * ## 为什么删 `primary_flag`
 *
 * 它原来干两件事：
 *   1. **谁应答** —— 没人被 @ 时只有 primary 说话（`route()` 的兜底）
 *   2. **房间标题取谁** —— 取 primary 的名字
 *
 * 028/029 之后一个房间只有它自己的那个 bot（`bots.domain_id` = 房间 id，1:1 不可换），
 * 「谁应答」退化成「房间里唯一的那个 bot」—— 标记本身不再携带信息。
 * 028 里「按类型挑模板」也改成「同类型建得最早的那个」。
 *
 * ## 为什么删 `persona_ref`
 *
 * 它是「人设写成代码贡献点」的预留位，从建列起**一行都没写过**（生产实测全 NULL），
 * 人设一直是 `bot_profiles.instructions` 文本。留着只会让人以为有第二条路。
 *
 * ## 顺序要紧
 *
 * `bot_profiles_primary` 是**部分唯一索引**（`ON bot_profiles(type) WHERE primary_flag = 1`），
 * SQLite 不允许删被索引引用的列 —— 必须先 DROP INDEX 再 DROP COLUMN。
 *
 * 幂等：索引 / 列不存在就跳过（新库的建表语句里已经都没有了）。
 */
export const migration: Migration = {
    id: 'drop-primary-and-persona-ref',
    title: '删列：primary_flag（主/次）与 persona_ref（人设代码位）',
    plan: {
        from: 'bot_profiles.primary_flag / persona_ref、room_members.primary_flag',
        to: '房间的 bot 就是它自己那一个；人设只有 instructions 文本',
        note: '一个房间一个 bot 之后「谁应答」不再需要标记',
        rows: (rt) => {
            if (!rt.hasTable('bot_profiles')) return -1;
            // 有 primary 标记的角色数（删了就没了，迁移页据此告诉人「删的是什么」）
            if (!rt.columns('bot_profiles').has('primary_flag')) return 0;
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM bot_profiles WHERE primary_flag = 1').get() as {
                n: number;
            };
            return row.n;
        },
    },
    done: (rt) => {
        if (!rt.hasTable('bot_profiles')) return true;
        const profiles = rt.columns('bot_profiles');
        const members = rt.hasTable('room_members') ? rt.columns('room_members') : new Set<string>();
        return (
            !profiles.has('primary_flag') &&
            !profiles.has('persona_ref') &&
            !members.has('primary_flag')
        );
    },
    up: (rt) => {
        if (!rt.hasTable('bot_profiles')) return;
        // 1) 先拆索引（部分唯一索引引用 primary_flag，SQLite 不允许删被索引引用的列）
        rt.db.exec('DROP INDEX IF EXISTS bot_profiles_primary');
        // 2) 再删列
        const profiles = rt.columns('bot_profiles');
        for (const column of ['primary_flag', 'persona_ref']) {
            if (!profiles.has(column)) continue;
            try {
                rt.db.exec(`ALTER TABLE bot_profiles DROP COLUMN ${column}`);
            } catch (error) {
                throw new Error(`删列失败 bot_profiles.${column}：${(error as Error).message}`);
            }
        }
        if (rt.hasTable('room_members') && rt.columns('room_members').has('primary_flag')) {
            try {
                rt.db.exec('ALTER TABLE room_members DROP COLUMN primary_flag');
            } catch (error) {
                throw new Error(`删列失败 room_members.primary_flag：${(error as Error).message}`);
            }
        }
        rt.log('bot_profiles.primary_flag / persona_ref、room_members.primary_flag 已删除');
    },
};
