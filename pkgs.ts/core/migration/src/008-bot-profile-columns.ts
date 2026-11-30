import type { Migration } from './types.js';

/**
 * 老库补列：机器人配置的 per-task 归属（2026-11-26）。
 * 老行 domain 全为 null = type 级配置（模板），向后兼容。
 */
export const migration: Migration = {
    id: 'bot-profile-columns',
    title: '补列：bot_profiles.domain_type / domain_id / persona_ref',
    plan: {
        from: 'bot_profiles',
        to: '+ domain_type / domain_id / persona_ref',
        note: '补归属与人设三列',
        rows: (rt) =>
            rt.hasTable('bot_profiles')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM bot_profiles').get() as { n: number }).n
                : -1,
    },
    done: (rt) => {
        // **只认 persona_ref**：domain 两列已由 030（drop-profile-domain）退役 —— 它们当年加在
        // 「角色」上是错的（角色是出生模板，一个模板服务多个任务，domain_id 结构上填不了）。
        //
        // 为什么必须改判据而不是留着：030 删列后，原来那句 `every(...)` 会**永远返回 false**。
        // 现在不会出事 —— 执行器「已记账就跳过」、启动闸门与迁移页都只认 recorded，三处都不看
        // done()。但留着会让读代码的人以为「这条迁移一直没做完」，所以按现实改掉。
        return rt.columns('bot_profiles').has('persona_ref');
    },
    up: (rt) => {
        const columns = rt.columns('bot_profiles');
        for (const column of ['domain_type', 'domain_id', 'persona_ref']) {
            if (!columns.has(column)) rt.db.exec(`ALTER TABLE bot_profiles ADD COLUMN ${column}`);
        }
    },
};
