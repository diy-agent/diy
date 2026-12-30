import type { Migration, MigrationRuntime } from './types.js';

/**
 * 遗留清理（2026-12-30，Work #256 u5；设计 docs/plans/2026-12-30-legacy-cleanup.md）。
 *
 * 只做「删」四样 —— prod 只读核对确认无消费者 / 已停写（数字是 12-30 实测）：
 *   1. `work_links` 表整张删（0 行；`links.*` RPC 与 blocks 环校验同轮从代码里删掉）。
 *   2. `chat_focus_work` 表整张删（2 行已导出 JSON 快照进方案文档；u80 去聚焦后无读写口）。
 *   3. `work_works.pinned_at` 列删（0 非空；pin 全下线 —— UI 那条通道 projection 根本不读）。
 *   4. `work_items.assignee_bot_id` 列删（2759 非空行 100% = 该 work 租约 `worker_bot_id` 的
 *      冗余快照，u78 租约改 Work 级后已停写；无消费者）。
 *
 * 不可逆：迁移前备份由迁移器统一做（backupBeforeMigrate）；prod 演练走 `./sha.sh migrate verify`。
 * 幂等：表 / 列已经不在就跳过；done() 要求四项都不在。
 * 历史 001–157 迁移文件与 checksum 不改。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

function countOf(rt: MigrationRuntime, table: string): number {
    if (!rt.hasTable(table)) return 0;
    const row = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
}

function nonNullOf(rt: MigrationRuntime, table: string, column: string): number {
    if (!hasColumn(rt, table, column)) return 0;
    const row = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} IS NOT NULL`).get() as
        | { n?: unknown }
        | undefined;
    return Number(row?.n ?? 0);
}

export const migration: Migration = {
    id: 'legacy-cleanup',
    title: '遗留清理：删 work_links · chat_focus_work · work_works.pinned_at · work_items.assignee_bot_id',
    plan: {
        from: 'work_links 表 / chat_focus_work 表 / work_works.pinned_at 列 / work_items.assignee_bot_id 列',
        to: '四者都不在（其余表、索引与数据不动）',
        note: '不可逆删表 / 删列；迁移前备份（演练走副本）',
        rows: (rt) =>
            countOf(rt, 'work_links') +
            countOf(rt, 'chat_focus_work') +
            nonNullOf(rt, 'work_works', 'pinned_at') +
            nonNullOf(rt, 'work_items', 'assignee_bot_id'),
    },
    done: (rt) => {
        if (rt.hasTable('work_links')) return false;
        if (rt.hasTable('chat_focus_work')) return false;
        if (hasColumn(rt, 'work_works', 'pinned_at')) return false;
        if (hasColumn(rt, 'work_items', 'assignee_bot_id')) return false;
        return true;
    },
    up: (rt) => {
        rt.transaction(() => {
            const dropped: string[] = [];

            // 1. work_links（索引 work_links_to 随表删）
            const links = countOf(rt, 'work_links');
            if (rt.hasTable('work_links')) {
                rt.db.exec('DROP TABLE work_links');
                dropped.push(`work_links(${String(links)} 行)`);
            }

            // 2. chat_focus_work（索引 chat_focus_work_work 随表删）
            const focus = countOf(rt, 'chat_focus_work');
            if (rt.hasTable('chat_focus_work')) {
                rt.db.exec('DROP TABLE chat_focus_work');
                dropped.push(`chat_focus_work(${String(focus)} 行)`);
            }

            // 3. work_works.pinned_at（SQLite ≥3.35 支持 DROP COLUMN；同 151 做法）
            if (hasColumn(rt, 'work_works', 'pinned_at')) {
                const pinned = nonNullOf(rt, 'work_works', 'pinned_at');
                rt.db.exec('ALTER TABLE work_works DROP COLUMN pinned_at');
                dropped.push(`work_works.pinned_at(${String(pinned)} 非空)`);
            }

            // 4. work_items.assignee_bot_id
            if (hasColumn(rt, 'work_items', 'assignee_bot_id')) {
                const assigned = nonNullOf(rt, 'work_items', 'assignee_bot_id');
                rt.db.exec('ALTER TABLE work_items DROP COLUMN assignee_bot_id');
                dropped.push(`work_items.assignee_bot_id(${String(assigned)} 非空)`);
            }

            if (dropped.length === 0) {
                rt.log('legacy-cleanup：四样都已不在（无需清理）');
            } else {
                rt.log(`legacy-cleanup：删 ${dropped.join('、')}`);
            }
        });
    },
};
