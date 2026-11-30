import type { Migration } from './types.js';

/**
 * 给 `turn_facts` 补 `pricing` 列：这一轮**按什么价**算的（模型 / 价目 / 峰谷倍率快照）。
 *
 * `cost` 只回答「花了多少」，回答不了用户真正会追问的两句：
 *   · 这笔为什么比昨天贵？（峰价 ×2 / 换了模型 / 价目被改）
 *   · 这轮用的是哪家的哪个模型？（房间的模型可以随时切，历史轮不能只看当前值）
 * 价目会变，所以要把**当时生效的价目**一起存下来 —— 与 `cost` 同一个理由：历史账不能被今天的价改写。
 *
 * 老行 `pricing` 为 NULL = 当时没记（不是「免费」）。不补算。
 */
export const migration: Migration = {
    id: 'turn-pricing',
    title: 'turn_facts 加 pricing 列（计价快照）',
    plan: {
        from: 'turn_facts 只有 cost（金额）',
        to: 'turn_facts.cost + pricing（模型 / 价目 / 峰谷倍率 JSON）',
        note: '只加列；老行 NULL = 当时没记，不补算',
    },
    done: (rt) => !rt.hasTable('turn_facts') || rt.columns('turn_facts').has('pricing'),
    up: (rt) => {
        if (!rt.hasTable('turn_facts')) return;
        rt.db.exec('ALTER TABLE turn_facts ADD COLUMN pricing TEXT');
    },
};
