// workitem-priority-migration.test.ts —— 迁移 161 workitem-priority（2026-12-30 Work #278）：
//   · `work_items` 加列 `priority TEXT`（P0-P3；NULL = 未设 —— 没有默认值）；
//   · 存量行原样（补的列全 NULL）；幂等；`done()` 判据 = 列在不在。
import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

import { TEST_PROJECT_ID, openTestStore } from './test-store';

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
            store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
            undefined,
        columns: (table: string): Set<string> =>
            new Set(
                (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
                    (row) => row.name,
                ),
            ),
        log: () => undefined,
    } as unknown as MigrationRuntime;
}

describe('迁移 161 workitem-priority', () => {
    function setup() {
        const store = openTestStore(':memory:');
        store.saveWork({
            id: 'w1',
            title: 'Work 一',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
        });
        const item = store.saveWorkItem({ workId: 'w1', workitem: '要做一件事', status: 'open', priority: 'P2' });
        const migration = migrations.find((entry) => entry.id === 'workitem-priority');
        expect(migration).toBeDefined();
        if (migration === undefined) throw new Error('missing migration');
        // 把 schema 摆回 160 形态（把列删掉）—— 模拟老库
        store.db.exec('ALTER TABLE work_items DROP COLUMN priority');
        return { store, item, migration };
    }

    it('加列 priority TEXT：存量行原样（priority = NULL）；幂等；done() 跟着变真', () => {
        const { store, item, migration } = setup();
        const rt = runtimeOf(store);
        expect(rt.columns('work_items').has('priority')).toBe(false);
        expect(migration.done?.(rt as never)).toBe(false);

        migration.up(rt as never);
        expect(rt.columns('work_items').has('priority')).toBe(true);
        expect(migration.done?.(rt as never)).toBe(true);
        const row = store.workItemOf('w1', item.id);
        expect(row?.priority).toBeNull();
        expect(row?.workitem).toBe('要做一件事');

        // 幂等：再跑一次不报错、数据不动
        expect(() => migration.up(rt as never)).not.toThrow();
        expect(store.workItemOf('w1', item.id)?.priority).toBeNull();
    });
});
