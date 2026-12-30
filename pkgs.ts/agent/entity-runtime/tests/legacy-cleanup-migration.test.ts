// legacy-cleanup-migration.test.ts —— 迁移 159（2026-12-30，Work #256 u5；docs/plans/2026-12-30-legacy-cleanup.md）：
//   · work_links 表删（索引 work_links_to 随表删）；
//   · chat_focus_work 表删（索引 chat_focus_work_work 随表删）；
//   · work_works.pinned_at 列删；
//   · work_items.assignee_bot_id 列删；
//   · 其余表 / 数据 / 索引不动；foreign_key_check / integrity_check 干净；幂等。
import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

import { applyLegacyCleanup, openTestStore, rewindLegacyCleanup } from './test-store';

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

describe('迁移 159 legacy-cleanup', () => {
    function setup() {
        const store = openTestStore(':memory:');
        store.saveWork({
            id: 'w1',
            title: 'Work 一',
            projectId: 'proj:test',
            dir: null,
            status: 'open',
            closedAt: null,
        });
        store.saveWorkItem({ workId: 'w1', workitem: '要做一件事', status: 'open' });
        // 摆回 159 之前的形态并种上四样旧数据
        rewindLegacyCleanup(store);
        store.db.prepare('UPDATE work_works SET pinned_at = 123 WHERE id = ?').run('w1');
        store.db.prepare("UPDATE work_items SET assignee_bot_id = 'bot-old' WHERE work_id = ?").run('w1');
        store.db.prepare("INSERT INTO work_links (from_id, to_id, kind) VALUES ('w1', 'w2', 'related')").run();
        store.db.prepare("INSERT INTO chat_focus_work (chat_id, work_id, at) VALUES ('c1', 'w1', 100)").run();
        const migration = migrations.find((item) => item.id === 'legacy-cleanup');
        expect(migration).toBeDefined();
        if (migration === undefined) throw new Error('missing migration');
        return { store, migration };
    }

    it('删表 / 删列：四样都不在，其余数据不动；幂等', () => {
        const { store, migration } = setup();
        const rt = runtimeOf(store);
        const itemsBefore = countOf(store, 'work_items');
        const worksBefore = countOf(store, 'work_works');

        expect(migration.done(rt)).toBe(false);
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);

        // 表与列
        expect(rt.hasTable('work_links')).toBe(false);
        expect(rt.hasTable('chat_focus_work')).toBe(false);
        expect(rt.columns('work_works').has('pinned_at')).toBe(false);
        expect(rt.columns('work_items').has('assignee_bot_id')).toBe(false);

        // 索引：随表删；其余索引仍在
        const indexes = indexNames(store);
        expect(indexes.has('work_links_to')).toBe(false);
        expect(indexes.has('chat_focus_work_work')).toBe(false);
        expect(indexes.has('work_items_number')).toBe(true);
        expect(indexes.has('work_items_work')).toBe(true);
        expect(indexes.has('work_works_project')).toBe(true);

        // 数据原样
        expect(countOf(store, 'work_works')).toBe(worksBefore);
        expect(countOf(store, 'work_items')).toBe(itemsBefore);
        expect(store.db.prepare('SELECT id, title, status FROM work_works WHERE id = ?').get('w1')).toEqual({
            id: 'w1',
            title: 'Work 一',
            status: 'open',
        });
        expect(
            store.db.prepare('SELECT work_id, workitem FROM work_items WHERE work_id = ?').get('w1'),
        ).toEqual({ work_id: 'w1', workitem: '要做一件事' });

        // 完整性
        expect(store.db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(store.db.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);

        // 幂等：再跑一次不变（也不抛）
        const snapshot = JSON.stringify([
            store.db.prepare('SELECT * FROM work_works ORDER BY rowid').all(),
            store.db.prepare('SELECT * FROM work_items ORDER BY rowid').all(),
        ]);
        migration.up(rt);
        expect(
            JSON.stringify([
                store.db.prepare('SELECT * FROM work_works ORDER BY rowid').all(),
                store.db.prepare('SELECT * FROM work_items ORDER BY rowid').all(),
            ]),
        ).toBe(snapshot);
    });

    it('测试辅助 applyLegacyCleanup 与迁移 up 同效（删四样）', () => {
        const { store } = setup();
        applyLegacyCleanup(store);
        const rt = runtimeOf(store);
        expect(rt.hasTable('work_links')).toBe(false);
        expect(rt.hasTable('chat_focus_work')).toBe(false);
        expect(rt.columns('work_works').has('pinned_at')).toBe(false);
        expect(rt.columns('work_items').has('assignee_bot_id')).toBe(false);
    });

    it('新库（基座 + 全部迁移）终态：四样都不在；done() 为 true', () => {
        const store = openTestStore(':memory:');
        const rt = runtimeOf(store);
        const tables = new Set(
            (
                store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
            ).map((row) => row.name),
        );
        expect(tables.has('work_links')).toBe(false);
        expect(tables.has('chat_focus_work')).toBe(false);
        expect(rt.columns('work_works').has('pinned_at')).toBe(false);
        expect(rt.columns('work_items').has('assignee_bot_id')).toBe(false);
        const migration = migrations.find((item) => item.id === 'legacy-cleanup');
        expect(migration?.done(rt)).toBe(true);
    });
});
