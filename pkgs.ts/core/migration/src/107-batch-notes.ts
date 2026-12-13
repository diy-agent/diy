import type { Migration } from './types.js';

/**
 * 批次上的「人的意见」：`task_batches.notes`（JSON 数组）（2026-12-13 用户裁）。
 *
 * ## 为什么挂在批次上，而不是需求上
 *
 * 用户 12-13 定的三条（讨论后拍的）：
 *   · 批注**只在批次卡上写，永远对整批**（不拆「针对哪几条」）；
 *   · 单条需求上不留批注入口 —— bot 一轮干的是一整批，两份记录会让它读两处；
 *   · 批注没收掉时**挡收批**（同「有待改就不给收」口径）。
 *
 * 一条批注的形状与 unit 上那套 reviewNotes 同构（三态一条批注、写手不同）：
 * `{ id, text, state: 'todo' | 'check' | 'done', reply, at }`
 * 人写 → todo（bot 的活）；bot 盖章 → check（人的活）；人收 → done。
 *
 * 为什么用 JSON 列而不是子表：一批的批注就那么几条、永远跟着批走、没有跨批查询 ——
 * 和 `todos` / `git` 同一个道理。老库该列不存在时这里补上，`readBatchRow` 缺省给 `[]`。
 */
export const migration: Migration = {
    id: 'batch-notes',
    title: '批次上的意见：task_batches 加 notes（JSON）',
    plan: {
        from: '人的意见只能写在单条需求上（unit.review_notes），批次级问题没处说',
        to: '批注挂在批次上（一批一份），条目不承载意见',
        note: '不动老数据：老的 unit.review_notes 原样留着（下一版再清），新批注只进 batch.notes',
        rows: () => 0,
    },
    done: (rt) => !rt.hasTable('task_batches') || rt.columns('task_batches').has('notes'),
    up: (rt) => {
        if (rt.hasTable('task_batches') && !rt.columns('task_batches').has('notes')) {
            rt.db.exec("ALTER TABLE task_batches ADD COLUMN notes TEXT NOT NULL DEFAULT '[]'");
        }
    },
};
