import type { Migration } from './types.js';

/**
 * 任务日志加作者列（2026-12-31，Work #304 u1）：`work_journal.writer`。
 *
 * 存量日志没有作者（`writer` 留 NULL，读端按「他人写」兜底）—— 那时一个 Work 的日志
 * 是 owner 与 worker 混写在一起，看不出哪条是谁写的（worker 会把 owner 定的决策当成
 * 自己的待办）。新写入的日志记写它的 bot id（或 human / system 这类 actor 记号）。
 *
 * 只加列，不搬数据；幂等（列已存在就跳过）。
 */
export const migration: Migration = {
    id: 'work-journal-writer',
    title: 'work_journal 加 writer 列（日志作者 = 写它的 bot id / actor 记号）',
    plan: {
        from: 'work_journal 无作者列（owner 与 worker 的日志混在一起）',
        to: 'work_journal.writer TEXT（存量 NULL；新日志记 bot id / human / system）',
        note: '只加列，不搬数据；可逆：drop column（本轮不删）',
    },
    done: (rt) => !rt.hasTable('work_journal') || rt.columns('work_journal').has('writer'),
    up: (rt) => {
        rt.transaction(() => {
            if (rt.hasTable('work_journal') && !rt.columns('work_journal').has('writer')) {
                rt.db.exec('ALTER TABLE work_journal ADD COLUMN writer TEXT;');
            }
            rt.log('work-journal-writer：work_journal.writer 已加');
        });
    },
};
