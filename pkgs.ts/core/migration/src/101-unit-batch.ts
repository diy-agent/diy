import type { Migration } from './types.js';

/**
 * 账本条目加**批次标签**列（2026-12-12 用户裁：「分批次开发的活，一条一条验收太碎」）。
 *
 * 与 2026-11-25 退役的那套 `batch_*`（交付批次：`batch_units` 表 + 一批打包一个 worktree +
 * 排期约束）**不是一回事**，别把它接回去：
 *   · 旧的是**排期**：谁和谁必须一起做、按批串行 —— 要人提前排一遍、排完还得维护；
 *   · 这条只是**标签**：几条需求同属一片改动（同几份文件、同一次验收），给同一个短名。
 *     不参与 ready / focus 的推导，不约束先后 —— 焦点仍只有一条（2026-12-12 用户裁）。
 * 它换来的只有两件轻量的事：界面上按批分组看进度、一批一次收。
 *
 * 为什么是 `batch` 而不是复用老库的死列 `batch_id`：那一列指向早已删除的 `batch_units`
 * 外键（SQLite 删不掉列），语义是「交付批次」，复用会让后来人以为排期又回来了；
 * 而且新库的建表语句里根本没有那一列。空串 = 没分批。
 */
export const migration: Migration = {
    id: 'unit-batch',
    title: '账本加「批次标签」列（分批开发 / 整批验收，焦点仍单一）',
    plan: {
        from: 'task_units 没有表达「这几条是同一批改动」的地方',
        to: 'task_units.batch（TEXT，默认空串 = 没分批）',
        note: '只加列，不改存量行（全部为空 = 未分批）',
        rows: (rt) => {
            if (!rt.hasTable('task_units')) return -1;
            return rt.columns('task_units').has('batch') ? 0 : 1;
        },
    },
    done: (rt) => !rt.hasTable('task_units') || rt.columns('task_units').has('batch'),
    up: (rt) => {
        if (!rt.hasTable('task_units')) return;
        if (rt.columns('task_units').has('batch')) return;
        rt.db.prepare("ALTER TABLE task_units ADD COLUMN batch TEXT NOT NULL DEFAULT ''").run();
        rt.log('task_units.batch：列已加（默认空串 = 未分批）');
    },
};
