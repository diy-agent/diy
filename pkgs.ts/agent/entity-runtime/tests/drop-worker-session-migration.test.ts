// drop-worker-session-migration.test.ts —— 迁移 165 drop-worker-session（2026-12-31，Work #305 重做）：
//   · 删 work_works.worker_session_id 列（合并到 worker_bot_id：bot 是单 session 的，session 由 bot 反查
//     agent_bots.domain_id）；
//   · 其余列 / 数据不动（worker_bot_id / fencing_token / review_state、其他表原样）；
//   · 幂等；`done()` 判据 = 列不在。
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
            store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined,
        columns: (table: string): Set<string> =>
            new Set((store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name)),
        log: () => undefined,
    } as unknown as MigrationRuntime;
}

describe('迁移 165 drop-worker-session', () => {
    function setup() {
        const store = openTestStore(':memory:');
        store.saveWork({
            id: 'w1',
            title: 'Work 一',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            ownerBotId: 'owner-bot',
            workerBotId: 'bot-w',
            fencingToken: 2,
        });
        store.saveWorkItem({ workId: 'w1', workitem: '要做一件事', status: 'open' });
        // 摆回 165 之前的形态：把列加回来（模拟老库还在写 worker_session_id）+ 种上执行者列
        store.db.exec('ALTER TABLE work_works ADD COLUMN worker_session_id TEXT');
        store.db
            .prepare("UPDATE work_works SET worker_bot_id = 'bot-w', fencing_token = 2, worker_session_id = 'sess-w' WHERE id = 'w1'")
            .run();
        const migration = migrations.find((entry) => entry.id === 'drop-worker-session');
        expect(migration).toBeDefined();
        if (migration === undefined) throw new Error('missing migration');
        return { store, migration };
    }

    it('删列 worker_session_id：其余列 / 数据不动；幂等；done() 跟着变真', () => {
        const { store, migration } = setup();
        const rt = runtimeOf(store);
        expect(rt.columns('work_works').has('worker_session_id')).toBe(true);
        expect(migration.done(rt)).toBe(false);

        migration.up(rt);
        expect(rt.columns('work_works').has('worker_session_id')).toBe(false);
        expect(migration.done(rt)).toBe(true);

        // 数据不丢：执行者列 / token / WorkItem 原样（session 由 bot 反查，不在这一列）
        const work = store.workOf('w1');
        expect(work).toMatchObject({ workerBotId: 'bot-w', fencingToken: 2, ownerBotId: 'owner-bot' });
        expect(store.listWorkItems('w1').map((item) => item.workitem)).toEqual(['要做一件事']);

        // 幂等：再跑一次不报错、数据不动
        expect(() => migration.up(rt)).not.toThrow();
        expect(store.workOf('w1')?.workerBotId).toBe('bot-w');
    });
});
