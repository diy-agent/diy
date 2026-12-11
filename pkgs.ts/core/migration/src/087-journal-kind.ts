import type { Migration } from './types.js';

/**
 * 三本日志合成一个事件 kind：`task/project/workflow.journal` → `journal`（2026-12-11，u242 ④）。
 *
 * ## 为什么
 *
 * 日志事件的读者只有一处（`journalOf`，UI 的「日志」栏 + 下一轮 system 的 `journal` 节），
 * 而它按 **`subject`（领域 id）** 取 —— 实体类型对读者没有任何信息量，只是让
 * 「事件有几种」这个数字虚高（11 种里有 2 种是同一件事的变体）。
 *
 * ## 兼容
 *
 * 读端同时认新名与旧名（`event = 'journal' OR event LIKE '%.journal'`），所以这条迁移
 * 只改历史行、不要求代码先上；反过来也一样，先跑迁移也不会让旧读端读不到
 * （旧读端按 `<type>.journal` 精确匹配，会读不到 —— 所以**迁移与代码一起发**）。
 *
 * 判据：`events` 里不再有 `*.journal` 三兄弟。
 */
export const migration: Migration = {
    id: 'journal-kind',
    title: '日志事件合成一个 kind（task/project/workflow.journal → journal）',
    plan: {
        from: '`task.journal` / `project.journal` / `workflow.journal` 三种',
        to: '`journal` 一种（读端只按 subject 取，类型没有信息量）',
        note: '只改 event 名，data 一字不动；读端兼容旧名',
        detail: (rt): string => {
            if (!rt.hasTable('events')) return '没有 events';
            const row = rt.db
                .prepare(
                    "SELECT COUNT(*) AS n FROM events WHERE event IN ('task.journal','project.journal','workflow.journal')",
                )
                .get() as { n: number };
            return `${String(row.n)} 条日志事件改名`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('events')) return true;
        const row = rt.db
            .prepare(
                "SELECT COUNT(*) AS n FROM events WHERE event IN ('task.journal','project.journal','workflow.journal')",
            )
            .get() as { n: number };
        return Number(row.n) === 0;
    },
    up: (rt): void => {
        if (!rt.hasTable('events')) return;
        rt.transaction(() => {
            const result = rt.db
                .prepare(
                    "UPDATE events SET event = 'journal' WHERE event IN ('task.journal','project.journal','workflow.journal')",
                )
                .run();
            rt.log(`journal-kind：${String(result.changes)} 条日志事件改名为 journal`);
        });
    },
};
