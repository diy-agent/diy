import type { Migration, MigrationRuntime } from './types.js';

/**
 * 清掉 `entity_items` 里挂在不存在的房上的历史行（2026-12-12，u272）。
 *
 * ## 是什么、为什么会有
 *
 * `entity_items` 是时间线（chat / tool / notice / error），记录表**没有外键** ——
 * 所以「先删了房、后来才补上清理逻辑」的那段时间里删掉的房，它们的 items 会留在原地。
 * 生产实测 16 行 / 3 个实体（2026-12-12）：
 *   · `fl-01a25454` 11 行（12-08 删掉的 run）
 *   · `proj:dbg5-mwecurii` 3 行 + `proj:dbg6-mwed9nkn` 2 行（11-13 的调试项目）
 *
 * `deleteRoom` 现在**已经**清 items（`db.ts` 里删除清单的第一条），所以这 16 行不是
 * 「清理漏了」而是「清理逻辑上线之前留下的」—— 这次只做存量。
 *
 * ## 判据
 *
 * 与 `verify-migrations.ts` 的 `orphan-entity-items` **同一条 SQL**（「这个房存在吗」由
 * 三张域表回答：tasks / projects / flow_runs）。别自己另写一套 —— 判据两处不一致时，
 * 迁移清完自检还在报数，最难查。
 *
 * ## 空库不动（为什么要有 `hasDomainRows` 这层守卫）
 *
 * 三张域表**全是空**的库，说明它不是「有房、有几个房被删了」，而是「还没开始用的库 /
 * 只为了测某条迁移而手工搭的最小库」—— 这种库里的 items 不是孤儿，是夹具。
 * 2026-12-12 实测：`081-bot-id-refs` 的测试就是这种库（手搭 bots + entity_items，
 * 不建 tasks），没有这层守卫时它那两条历史消息会被这条迁移当场删掉、测试变红。
 *
 * ## 风险与代价
 *
 * 删的是不可恢复的历史（16 行调试痕迹）。删前查过：这些 id 在 tasks / projects /
 * flow_runs / bots 里都没有行，界面上没有任何入口能打开它们。
 */
/**
 * 自检与迁移共用的一条判据：「这个房存在吗」由域表回答（tasks / projects / flow_runs）。
 *
 * 2026-12-15：flow 已整体删除（迁移 113 DROP 掉 flow_runs）。那之后这一条不能再引用
 * 那张表，否则重跑这条迁移的库会 `no such table` —— 表不在 = 那个域不再存在，子句省略。
 */
function whereOrphan(rt: MigrationRuntime): string {
    const flow = rt.hasTable('flow_runs')
        ? '\n        AND NOT EXISTS (SELECT 1 FROM flow_runs f WHERE f.id = entity_items.entity_id)'
        : '';
    return `NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id = entity_items.entity_id)
        AND NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = entity_items.entity_id)${flow}`;
}

function orphanCount(rt: MigrationRuntime): number {
    return (rt.db.prepare(`SELECT COUNT(*) AS n FROM entity_items WHERE ${whereOrphan(rt)}`).get() as { n: number })
        .n;
}

/** 这三张表合计有行 ⇒ 这是个「真在用的库」，孤儿清理才动手（理由见文件头） */
function hasDomainRows(rt: MigrationRuntime): boolean {
    for (const table of ['tasks', 'projects', 'flow_runs']) {
        if (!rt.hasTable(table)) continue;
        const row = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
        if (row.n > 0) return true;
    }
    return false;
}

export const migration: Migration = {
    id: 'drop-orphan-items',
    title: '删掉 entity_items 里挂在不存在的房上的历史行（16 行 / 3 个实体）',
    plan: {
        from: '`entity_items` 中 entity_id 在 tasks / projects / flow_runs 三处都认不出的行',
        to: '不存在（删除）',
        note:
            '判据与迁移自检 `orphan-entity-items` 是同一条 SQL；`deleteRoom` 已在运行时清 items，这条只清存量；' +
            '三张域表全空时不动（那是夹具库 / 新库）',
        rows: (rt) => orphanCount(rt),
    },
    done: (rt) => !hasDomainRows(rt) || orphanCount(rt) === 0,
    up: (rt): void => {
        if (!hasDomainRows(rt)) return;
        rt.transaction(() => {
            rt.db.prepare(`DELETE FROM entity_items WHERE ${whereOrphan(rt)}`).run();
        });
    },
};
