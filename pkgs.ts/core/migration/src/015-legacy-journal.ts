import type { Migration } from './types.js';

/** 老 `journal_entries` → `journal` 表（2026-12-12 起不再折进事件流），旧表留档 journal_entries_v0。 */
export const migration: Migration = {
    id: 'legacy-journal',
    title: '把老日志折进 entities',
    plan: {
        from: 'journal_entries',
        to: 'journal',
        note: '老日志进房间日志表（不再走事件流）',
        rows: (rt) =>
            rt.hasTable('journal_entries')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM journal_entries').get() as { n: number }).n
                : -1,
    },
    done: (rt) => !rt.hasTable('journal_entries'),
    up: (rt) => rt.legacyJournal(),
};
