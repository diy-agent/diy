import type { Migration } from './types.js';

/**
 * 执行记录补三列（2026-12-03）：让「这一步当时看到了什么、跑了多久」可直接回答。
 *
 *   input        发起这次执行时发出去的 prompt 快照（原来只能翻 room 消息反推）
 *   finished_at  收尾时间（null = 还没结束；开始时间用已有的 created_at）
 *
 * 为什么现在补：Flow view 的卡片要展开「这一轮到底给了 bot 什么、它答了什么」，
 * 没有 input 就只能按时间猜 room 里哪几条属于它。
 */
export const migration: Migration = {
    id: 'step-run-input',
    title: 'step_runs 加 input / finished_at',
    plan: {
        from: '只有 created_at / updated_at，没有输入快照',
        to: 'input（prompt 快照）+ started_at + finished_at',
        note: '幂等：列已存在就跳过',
    },
    done: (rt) => rt.columns('step_runs').has('finished_at'),
    up: (rt) => {
        const columns = rt.columns('step_runs');
        if (!columns.has('input')) rt.db.exec('ALTER TABLE step_runs ADD COLUMN input TEXT');
        if (!columns.has('finished_at')) rt.db.exec('ALTER TABLE step_runs ADD COLUMN finished_at INTEGER');
    },
};
