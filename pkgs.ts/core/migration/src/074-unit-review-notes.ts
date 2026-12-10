import type { Migration } from './types.js';

/**
 * 条目上加**人的批注**列（2026-12-10 用户裁：「验收不满意时如何批注」）。
 *
 * 为什么单开一列而不是复用 `todos`：写手不同 —— todo 只有 bot 写（它勾自己的完成），
 * 批注只有人写（bot 只能读，可盖自己的章「我改完了」，但**收掉**必须是人）。
 * 合成一列，bot 就能把人写的话勾掉，跟「bot 不能替人验收」是同一条底线。
 *
 * 形状：`[{ id, at, text, botDone, reply, resolved }]` —— 空数组 = 没人提过意见。
 * 只加列，不动存量行（默认 `'[]'`）。
 */
export const migration: Migration = {
    id: 'unit-review-notes',
    title: '账本加「人的批注」列（bot 只能盖章，收要人收）',
    plan: {
        from: 'task_units 没有存人意见的地方',
        to: 'task_units.review_notes（JSON 数组，默认空）',
        note: '只加列，不改存量行',
        rows: (rt) => {
            if (!rt.hasTable('task_units')) return -1;
            return rt.columns('task_units').has('review_notes') ? 0 : 1;
        },
    },
    done: (rt) => !rt.hasTable('task_units') || rt.columns('task_units').has('review_notes'),
    up: (rt) => {
        if (!rt.hasTable('task_units')) return;
        if (rt.columns('task_units').has('review_notes')) return;
        rt.db.prepare("ALTER TABLE task_units ADD COLUMN review_notes TEXT NOT NULL DEFAULT '[]'").run();
        rt.log('task_units.review_notes：列已加（默认空数组）');
    },
};
