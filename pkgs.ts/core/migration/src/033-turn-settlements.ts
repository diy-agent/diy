import type { Migration } from './types.js';

/**
 * `turn_facts` → `turn_settlements`：把「每轮结算」这个名字改对（2026-11-30 用户裁）。
 *
 * `facts` 太泛 —— 什么都能叫 fact，而这张表的语义很具体：一轮跑完的**结算**
 * （起止 / 用量 / 金额 / 计价快照 / 工具次数 / 怎么结束），就是界面上那行
 * 「完成 · 8s · 30.6k tokens · $0.0053」的来源。
 *
 * 只是改名，不动数据、不补算：索引随表改名会保留原名，所以单独 DROP + CREATE。
 * `done` 对「两张表都没有」返回 true —— 建表归 `003` / `020`，本迁移只负责改名。
 */
export const migration: Migration = {
    id: 'turn-settlements',
    title: 'turn_facts 改名 turn_settlements',
    plan: {
        from: 'turn_facts（facts 太泛，与「轮级事实条目」混淆）',
        to: 'turn_settlements（结算：起止 / 用量 / 金额 / 计价快照 / 工具次数 / 结局）',
        note: '纯改名：数据原样，索引重建；老行不补算',
    },
    done: (rt) => !rt.hasTable('turn_facts') || rt.hasTable('turn_settlements'),
    up: (rt) => {
        if (rt.hasTable('turn_facts') && !rt.hasTable('turn_settlements')) {
            rt.db.exec('ALTER TABLE turn_facts RENAME TO turn_settlements');
        }
        rt.db.exec('DROP INDEX IF EXISTS turn_facts_entity');
        rt.db.exec('CREATE INDEX IF NOT EXISTS turn_settlements_entity ON turn_settlements(entity_id, turn)');
    },
};
