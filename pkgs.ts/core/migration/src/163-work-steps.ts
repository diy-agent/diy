import type { Migration, MigrationRuntime } from './types.js';

/**
 * 动态步骤（2026-12-30，Work #283 试验）：`work_steps` + `work_events.step_id`。
 *
 * 结构：
 *   1) 新表 `work_steps`（横向的、需求之外的流程保证）：
 *        work_id + id（可读 slug）· title · type(do|wait) · status(open|waiting|done|cancelled) ·
 *        after(JSON step id 数组) · due_at · rev · data(type 私有 JSON) · created_at · updated_at
 *   2) `work_events` 加可空 `step_id`（step.* 事件挂到某条 step）。
 *
 * 只加表/列，不搬历史数据；幂等（表/列已存在就跳过）。
 */
function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

export const migration: Migration = {
    id: 'work-steps',
    title: 'work_steps（动态步骤）+ work_events.step_id',
    plan: {
        from: '无动态步骤（只有 work_items 清单）',
        to: 'work_steps 一张小表 + work_events.step_id（事件挂 step）',
        note: '只加表/列，不搬数据；可逆：drop table / drop column（本轮不删）',
        rows: (rt: MigrationRuntime) =>
            rt.hasTable('work_steps')
                ? Number(
                      (rt.db.prepare('SELECT COUNT(*) AS n FROM work_steps').get() as { n?: unknown } | undefined)?.n ??
                          0,
                  )
                : 0,
    },
    done: (rt) =>
        rt.hasTable('work_steps') &&
        rt.columns('work_steps').has('type') &&
        rt.columns('work_steps').has('data') &&
        (!rt.hasTable('work_events') || hasColumn(rt, 'work_events', 'step_id')),
    up: (rt) => {
        rt.transaction(() => {
            rt.db.exec(`
                CREATE TABLE IF NOT EXISTS work_steps (
                    work_id    TEXT NOT NULL,
                    id         TEXT NOT NULL,
                    title      TEXT NOT NULL,
                    type       TEXT NOT NULL CHECK (type IN ('do','wait')),
                    status     TEXT NOT NULL CHECK (status IN ('open','waiting','done','cancelled')),
                    after      TEXT NOT NULL DEFAULT '[]',
                    due_at     INTEGER,
                    rev        INTEGER NOT NULL DEFAULT 1,
                    data       TEXT NOT NULL DEFAULT '{}',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (work_id, id)
                );
            `);
            rt.db.exec('CREATE INDEX IF NOT EXISTS work_steps_work_status ON work_steps(work_id, status);');
            if (rt.hasTable('work_events') && !hasColumn(rt, 'work_events', 'step_id')) {
                rt.db.exec('ALTER TABLE work_events ADD COLUMN step_id TEXT;');
            }
            if (rt.hasTable('work_events')) {
                rt.db.exec('CREATE INDEX IF NOT EXISTS work_events_work_step ON work_events(work_id, step_id, seq);');
            }
            rt.log('work-steps：work_steps 已建表；work_events.step_id 已加');
        });
    },
};
