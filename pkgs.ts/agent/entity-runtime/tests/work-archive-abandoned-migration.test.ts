// work-archive-abandoned-migration.test.ts —— 迁移 164（Work #310 u1）数据级回归：
//   评审态 abandoned 的遗留 open Work（如 #195）收口归档：status=closed + closed_at + 执行者回 owner + settled 事件；
//   评审态保持 abandoned（历史事实不改）、WorkItem 不动（不伪造验收）、其它 open Work 不受影响；幂等。

import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

import { TEST_PROJECT_ID, openTestStore } from './test-store';

type Store = ReturnType<typeof openTestStore>;

function runtimeOf(store: Store): MigrationRuntime {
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

function setup() {
    const store = openTestStore(':memory:');
    store.saveWork({
        id: 'w-195',
        number: 195,
        title: '遗留已放弃',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        ownerBotId: 'bot-owner',
        workerBotId: 'bot-w',
        workerSessionId: 'sess-w',
        fencingToken: 2,
    });
    store.db
        .prepare("UPDATE work_works SET review_state = 'abandoned', fencing_token = 2 WHERE id = 'w-195'")
        .run();
    store.saveWorkItem({ workId: 'w-195', workitem: '还开着的条目', status: 'open' });
    store.saveWorkItem({ workId: 'w-195', workitem: '做完的条目', status: 'closed' });

    store.saveWork({
        id: 'w-open',
        number: 196,
        title: '正常进行中',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        ownerBotId: 'bot-owner',
    });
    store.saveWorkItem({ workId: 'w-open', workitem: '要做', status: 'open' });

    const migration = migrations.find((item) => item.id === 'work-archive-abandoned');
    expect(migration).toBeDefined();
    if (migration === undefined) throw new Error('missing migration 164');
    return { store, rt: runtimeOf(store), migration };
}

describe('迁移 164 work-archive-abandoned（数据级）', () => {
    it('open + abandoned → closed 归档；评审态保留、WorkItem 不动、其它 Work 不受影响', () => {
        const { store, rt, migration } = setup();
        expect(migration.done(rt)).toBe(false);
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);

        const w195 = store.workOf('w-195')!;
        expect(w195.status).toBe('closed');
        expect(w195.closedAt).toBeTypeOf('number');
        expect(w195.reviewState).toBe('abandoned');
        expect(w195.workerBotId).toBeNull();
        expect(w195.workerSessionId).toBeNull();
        expect(w195.fencingToken).toBe(3);

        // WorkItem 不伪造验收：原来 open 的仍 open
        const items = store.listWorkItems('w-195');
        expect(items.map((item) => item.status).sort()).toEqual(['closed', 'open']);

        // 补了一条 settled 事件（幂等键 event_id）
        const events = store.db
            .prepare("SELECT kind, actor, data FROM work_events WHERE work_id = 'w-195'")
            .all() as Array<{ kind: string; actor: string; data: string }>;
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ kind: 'settled', actor: 'system' });
        expect(events[0]!.data).toContain('abandoned');

        // 正常 open Work 完全不动
        const open = store.workOf('w-open')!;
        expect(open.status).toBe('open');
        expect(open.closedAt).toBeNull();
    });

    it('幂等：再跑一次不再改数据 / 不重复插事件', () => {
        const { store, rt, migration } = setup();
        migration.up(rt);
        const closedAt = store.workOf('w-195')!.closedAt;
        const eventsBefore = store.db.prepare('SELECT COUNT(*) AS n FROM work_events').get() as { n: number };
        migration.up(rt);
        expect(store.workOf('w-195')!.closedAt).toBe(closedAt);
        const eventsAfter = store.db.prepare('SELECT COUNT(*) AS n FROM work_events').get() as { n: number };
        expect(eventsAfter.n).toBe(eventsBefore.n);
    });
});
