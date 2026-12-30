// work-naming-migration.test.ts —— 迁移 157（2026-12-30，Work #256 u4；docs/plans/2026-12-30-work-naming.md）：
//   · work_tasks → work_works（索引 work_works_project）；
//   · work_items.task_id → work_id（索引 work_items_work）、work_flow_events.task_id → work_id
//     （索引 work_flow_events_work）、work_delegation_events.parent_task_id → parent_work_id；
//   · work_counters.scope 的 `task` → `work`（next 原样）；
//   · 行数不变、append-only 触发器仍在、foreign_key_check / integrity_check 干净；幂等。
import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

import { recreateLegacyWorkTables, rewindWorkNaming, openTestStore, seedBot } from './test-store';

function runtimeOf(store: ReturnType<typeof openTestStore>): MigrationRuntime {
    return {
        db: store.db,
        transaction: <T>(fn: () => T): T => {
            store.db.exec('BEGIN IMMEDIATE');
            try {
                const result = fn();
                store.db.exec('COMMIT');
                return result;
            } catch (error) {
                store.db.exec('ROLLBACK');
                throw error;
            }
        },
        hasTable: (name: string): boolean =>
            store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined,
        columns: (table: string): Set<string> =>
            new Set(
                (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
            ),
        log: () => undefined,
    } as unknown as MigrationRuntime;
}

function indexNames(store: ReturnType<typeof openTestStore>): Set<string> {
    return new Set(
        (
            store.db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
                .all() as Array<{ name: string }>
        ).map((row) => row.name),
    );
}

function countOf(store: ReturnType<typeof openTestStore>, table: string): number {
    return Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

describe('迁移 157 work-naming', () => {
    function setup() {
        const store = openTestStore(':memory:');
        // 157 时代还有这四张旧表（162 删的）：按 157 命名重建后再 rewindWorkNaming 摆回 156 形态
        recreateLegacyWorkTables(store);
        store.saveWork({
            id: 'w1',
            title: 'Work 一',
            projectId: 'proj:test',
            dir: null,
            status: 'open',
            closedAt: null,
        });
        store.saveWorkItem({ workId: 'w1', workitem: '要做一件事', status: 'open' });
        store.db
            .prepare(
                'INSERT INTO work_flow_events (work_id, at, kind, from_stage, to_stage, flow_id, "by") VALUES (?,?,?,?,?,?,?)',
            )
            .run('w1', 1000, 'advance', 'dev', 'review', 'dev', 'human');
        seedBot(store, { id: 'bot-w1', type: 'project', domainId: 'proj:test' });
        const migration = migrations.find((item) => item.id === 'work-naming');
        expect(migration).toBeDefined();
        if (migration === undefined) throw new Error('missing migration');
        rewindWorkNaming(store);
        return { store, migration };
    }

    it('改名表/列/索引 + counters 游标：数据原样、约束与触发器仍在；幂等', () => {
        const { store, migration } = setup();
        const rt = runtimeOf(store);
        const before = {
            work_tasks: countOf(store, 'work_tasks'),
            work_items: countOf(store, 'work_items'),
            work_flow_events: countOf(store, 'work_flow_events'),
            work_counters: countOf(store, 'work_counters'),
        };
        store.db
            .prepare('INSERT INTO work_delegation_events (event_id, delegation_id, parent_task_id, kind, attempt, at) VALUES (?,?,?,?,?,?)')
            .run('ev-1', 'dlg-1', 'w1', 'review-request', 1, 2000);

        expect(migration.done(rt)).toBe(false);
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);

        // 表 / 列
        expect(rt.hasTable('work_works')).toBe(true);
        expect(rt.hasTable('work_tasks')).toBe(false);
        expect(rt.columns('work_items').has('work_id')).toBe(true);
        expect(rt.columns('work_items').has('task_id')).toBe(false);
        expect(rt.columns('work_flow_events').has('work_id')).toBe(true);
        expect(rt.columns('work_flow_events').has('task_id')).toBe(false);
        expect(rt.columns('work_delegation_events').has('parent_work_id')).toBe(true);
        expect(rt.columns('work_delegation_events').has('parent_task_id')).toBe(false);

        // 索引跟随改名；不含 task 的旧索引名不留
        const indexes = indexNames(store);
        expect(indexes.has('work_works_project')).toBe(true);
        expect(indexes.has('work_items_work')).toBe(true);
        expect(indexes.has('work_flow_events_work')).toBe(true);
        expect(indexes.has('work_tasks_project')).toBe(false);
        expect(indexes.has('work_items_task')).toBe(false);
        expect(indexes.has('work_flow_events_task')).toBe(false);
        expect(indexes.has('work_items_number')).toBe(true);
        expect(indexes.has('work_delegation_events_parent')).toBe(true);

        // 数据原样
        expect(countOf(store, 'work_works')).toBe(before.work_tasks);
        expect(countOf(store, 'work_items')).toBe(before.work_items);
        expect(countOf(store, 'work_flow_events')).toBe(before.work_flow_events);
        expect(countOf(store, 'work_counters')).toBe(before.work_counters);
        expect(
            store.db.prepare('SELECT id, title FROM work_works WHERE id = ?').get('w1'),
        ).toEqual({ id: 'w1', title: 'Work 一' });
        expect(
            store.db.prepare('SELECT work_id, workitem FROM work_items WHERE work_id = ?').get('w1'),
        ).toEqual({ work_id: 'w1', workitem: '要做一件事' });
        expect(
            store.db.prepare('SELECT work_id, kind FROM work_flow_events WHERE work_id = ?').get('w1'),
        ).toEqual({ work_id: 'w1', kind: 'advance' });
        expect(
            store.db.prepare('SELECT parent_work_id, event_id FROM work_delegation_events WHERE event_id = ?').get('ev-1'),
        ).toEqual({ parent_work_id: 'w1', event_id: 'ev-1' });

        // 计数器游标：scope task → work（next 原样，编号不重置）
        const counter = store.db.prepare("SELECT scope, next FROM work_counters WHERE scope = 'work'").get() as
            | { scope: string; next: number }
            | undefined;
        expect(counter).toBeDefined();
        expect(store.db.prepare("SELECT COUNT(*) AS n FROM work_counters WHERE scope = 'task'").get()).toEqual({ n: 0 });

        // 触发器仍在（append-only）
        const triggers = new Set(
            (
                store.db
                    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'work_flow_events'")
                    .all() as Array<{ name: string }>
            ).map((row) => row.name),
        );
        expect(triggers.has('work_flow_events_no_update')).toBe(true);
        expect(triggers.has('work_flow_events_no_delete')).toBe(true);

        // 完整性
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(store.db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);

        // 幂等：再跑一次不变
        const snapshot = JSON.stringify(
            ['work_works', 'work_items', 'work_flow_events', 'work_delegation_events', 'work_counters'].map((table) =>
                store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
            ),
        );
        migration.up(rt);
        expect(
            JSON.stringify(
                ['work_works', 'work_items', 'work_flow_events', 'work_delegation_events', 'work_counters'].map((table) =>
                    store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
                ),
            ),
        ).toBe(snapshot);
    });

    it('新库（基座 + 全部迁移）终态：work_works / work_id / 索引 / 触发器 / 计数器 scope', () => {
        const store = openTestStore(':memory:');
        const tables = new Set(
            (
                store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
            ).map((row) => row.name),
        );
        expect(tables.has('work_works')).toBe(true);
        expect(tables.has('work_tasks')).toBe(false);
        const itemCols = new Set(
            (store.db.prepare('PRAGMA table_info(work_items)').all() as Array<{ name: string }>).map((row) => row.name),
        );
        expect(itemCols.has('work_id')).toBe(true);
        expect(itemCols.has('task_id')).toBe(false);
        const indexes = indexNames(store);
        expect(indexes.has('work_works_project')).toBe(true);
        expect(indexes.has('work_items_work')).toBe(true);
        // 162 把 work_flow_events 统一进 work_events（flow.* 事件）：157 改名的旧表/索引在终态不再存在
        expect(tables.has('work_flow_events')).toBe(false);
        expect(tables.has('work_events')).toBe(true);
        expect(indexes.has('work_events_work')).toBe(true);
        // 新库基座的计数器行也被 157 改成 work
        expect(store.db.prepare("SELECT COUNT(*) AS n FROM work_counters WHERE scope = 'task'").get()).toEqual({ n: 0 });
    });
});
