import type { Migration } from './types.js';

/**
 * 给 `turn_facts` 补 `cost` 列：每轮花费（USD）。
 *
 * 为什么要落金额而不是只落「模型 + 用量」事后重算：价目会变。用户上周看到「这轮 3 分」，
 * 改了 model.yaml 之后重算成 5 分 —— 这种会自己走的数没人敢拿来决定「今天还能不能继续烧」。
 * 所以每轮收尾时把当时算出来的金额写死，历史不动。
 *
 * 老行 `cost` 为 NULL = 当时没记（不是「免费」）。**不补算**：补算就是拿今天的价重写昨天的账，
 * 与上面那条理由自相矛盾。界面显示「—」。
 *
 * `done` 对「表还不存在」的情形返回 true：`003`/`020` 负责建表，本迁移只加列 ——
 * 若库老到没有 turn_facts，那是它自己的迁移没跑，不该由这里顺手建。
 */
export const migration: Migration = {
    id: 'turn-cost',
    title: 'turn_facts 加 cost 列（每轮花费）',
    plan: {
        from: 'turn_facts 只有 usage（tokens）',
        to: 'turn_facts.usage + cost（USD；老行 NULL = 当时没记）',
        note: '只加列，不补算历史；界面把 NULL 显示成「—」',
    },
    done: (rt) => !rt.hasTable('turn_facts') || rt.columns('turn_facts').has('cost'),
    up: (rt) => {
        if (!rt.hasTable('turn_facts')) return;
        rt.db.exec('ALTER TABLE turn_facts ADD COLUMN cost REAL');
    },
};
