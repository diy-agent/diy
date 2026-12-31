// work-model-collapse-migration.test.ts —— 迁移 162（2026-12-30，Work #281）的数据级回归：
//
//   ① work_worker_leases 的每行 → worker_assigned + （终态时）worker_released/expired/revoked 事件；
//      每个 Work 最新一张租约回填 work_works 当前执行者列（worker_bot_id / session / token / status / 心跳·过期·起止）；
//   ② work_delegations 每个 Work 最新一行 → review_state / review_request_id / review_revision；
//   ③ work_delegation_events → work_events（event_id 原样保留；workitem_id 由 delegation 的 parent_workitem_id 映射）；
//   ④ work_flow_events → work_events（kind 加 `flow.` 前缀，from/to/flowId/reason 进 data JSON）；
//   ⑤ 删四张旧表 + lease:* 计数器；重跑幂等（事件与 Work 行不变）。
import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

import { TEST_PROJECT_ID, openTestStore, rewindWorkModelCollapse } from './test-store';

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

/** 造迁移 162 之前的数据（157 命名：work_id / parent_work_id） */
function seedPre162(store: Store): void {
    const db = store.db;
    const lease = db.prepare(
        'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, ' +
            'status, heartbeat_at, expires_at, created_at, updated_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    // w1：token1 released（历史）→ token2 active（当前执行者）
    lease.run('wl-1', 'w1', 'pbot', 'wb1', 's1', 1, 'released', 100, 200, 100, 190, 190);
    lease.run('wl-2', 'w1', 'pbot', 'wb2', 's2', 2, 'active', 300, 400, 300, 300, null);
    // w2：token1 expired → token2 revoked（当前执行者 = revoked）
    lease.run('wl-3', 'w2', 'pbot', 'wb3', 's3', 1, 'expired', 50, 60, 50, 70, 70);
    lease.run('wl-4', 'w2', 'pbot', 'wb4', 's4', 2, 'revoked', 90, 95, 80, 120, 120);

    const delegation = db.prepare(
        'INSERT INTO work_delegations (id, lease_id, parent_workitem_id, request_id, revision, attempt, review_state, created_at, updated_at) ' +
            'VALUES (?,?,?,?,?,?,?,?,?)',
    );
    delegation.run('d1', 'wl-1', 'u1', 'req-1', 5, 1, 'pending', 160, 170);
    delegation.run('d2', 'wl-4', null, 'req-2', 3, 2, 'approved', 130, 140);

    const delegationEvent = db.prepare(
        'INSERT INTO work_delegation_events (event_id, delegation_id, parent_work_id, kind, reply_to, artifact_version, attempt, at, data) ' +
            'VALUES (?,?,?,?,?,?,?,?,?)',
    );
    delegationEvent.run('ev-1', 'd1', 'w1', 'review-request', null, 2, 1, 161, '{"note":"请审"}');
    delegationEvent.run('ev-2', 'd1', 'w1', 'review-approved', 'ev-1', 2, 1, 162, null);

    const flowEvent = db.prepare(
        'INSERT INTO work_flow_events (work_id, at, kind, from_stage, to_stage, flow_id, "by", reason) VALUES (?,?,?,?,?,?,?,?)',
    );
    flowEvent.run('w1', 110, 'advance', 'dev', 'verify', 'dev', 'human', null);
    flowEvent.run('w2', 80, 'switch', 'dev', '__assess__', 'dev', 'bot', '模板变更');

    db.prepare('INSERT INTO work_counters (scope, next) VALUES (?, ?)').run('lease:w1', 3);
}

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
    store.saveWork({
        id: 'w2',
        title: 'Work 二',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
    });
    rewindWorkModelCollapse(store);
    seedPre162(store);
    const rt = runtimeOf(store);
    const migration = migrations.find((item) => item.id === 'work-model-collapse');
    expect(migration).toBeDefined();
    if (migration === undefined) throw new Error('missing migration 162');
    return { store, rt, migration };
}

describe('迁移 162 work-model-collapse（数据级）', () => {
    it('leases → work_works 当前执行者列（最新一张）；delegations → review_*；旧四表删除 + lease 计数器清理', () => {
        const { store, rt, migration } = setup();
        expect(migration.done(rt)).toBe(false);
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);

        // 每个 Work 最新一张租约（按 fencing_token / created_at 取最大）回填当前执行者；
        // 读模型（v3）只读 executor 派生字段，老 lifecycle 列仍在库里（迁移回填原样，不读不写）；
        // worker_session_id 在迁移 165 删列，这里直接读库验 162 的回填（此时库里那列还在）
        expect(store.workOf('w1')).toMatchObject({
            workerBotId: 'wb2',
            fencingToken: 2,
            // delegation 最新一行（d1）回填评审投影
            reviewState: 'pending',
            reviewRequestId: 'req-1',
            reviewRevision: 5,
        });
        expect(
            (store.db.prepare('SELECT worker_session_id FROM work_works WHERE id = ?').get('w1') as { worker_session_id?: string }).worker_session_id,
        ).toBe('s2');
        expect(
            store.db
                .prepare(
                    'SELECT worker_status, worker_heartbeat_at, worker_expires_at, worker_started_at, worker_ended_at FROM work_works WHERE id = ?',
                )
                .get('w1'),
        ).toEqual({
            worker_status: 'active',
            worker_heartbeat_at: 300,
            worker_expires_at: 400,
            worker_started_at: 300,
            worker_ended_at: null,
        });
        expect(store.workOf('w2')).toMatchObject({
            workerBotId: 'wb4',
            fencingToken: 2,
            reviewState: 'approved',
            reviewRequestId: 'req-2',
            reviewRevision: 3,
        });
        expect(
            (store.db.prepare('SELECT worker_session_id FROM work_works WHERE id = ?').get('w2') as { worker_session_id?: string }).worker_session_id,
        ).toBe('s4');
        expect(
            store.db
                .prepare(
                    'SELECT worker_status, worker_heartbeat_at, worker_expires_at, worker_started_at, worker_ended_at FROM work_works WHERE id = ?',
                )
                .get('w2'),
        ).toEqual({
            worker_status: 'revoked',
            worker_heartbeat_at: 90,
            worker_expires_at: 95,
            worker_started_at: 80,
            worker_ended_at: 120,
        });

        // 旧四表已删，work_events 建好
        const tables = new Set(
            (
                store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
            ).map((row) => row.name),
        );
        for (const gone of [
            'work_worker_leases',
            'work_delegations',
            'work_delegation_events',
            'work_flow_events',
        ]) {
            expect(tables.has(gone)).toBe(false);
        }
        expect(tables.has('work_events')).toBe(true);
        // lease:* 计数器删掉；work 编号计数器不受影响
        expect(store.db.prepare("SELECT COUNT(*) AS n FROM work_counters WHERE scope LIKE 'lease:%'").get()).toEqual({
            n: 0,
        });
        expect(store.db.prepare("SELECT COUNT(*) AS n FROM work_counters WHERE scope = 'work'").get()).toEqual({
            n: 1,
        });
    });

    it('events：leases → worker_assigned + 终态事件（released/expired/revoked）；delegation_events / flow_events → work_events', () => {
        const { store, rt, migration } = setup();
        migration.up(rt);

        const w1 = store.listWorkEvents('w1');
        expect(w1.map((event) => event.kind)).toEqual([
            'worker_assigned',
            'worker_released',
            'worker_assigned',
            'review-request',
            'review-approved',
            'flow.advance',
        ]);
        expect(w1[0]).toMatchObject({
            eventId: 'worker:assigned:w1:1',
            workId: 'w1',
            kind: 'worker_assigned',
            actor: 'pbot',
            attempt: 1,
            at: 100,
        });
        expect(w1[0]?.data).toEqual({ workerBotId: 'wb1', sessionId: 's1', legacyLeaseId: 'wl-1' });
        expect(w1[1]).toMatchObject({
            eventId: 'worker:released:w1:1',
            kind: 'worker_released',
            actor: 'system',
            attempt: 1,
            at: 190,
        });
        expect(w1[2]).toMatchObject({ workId: 'w1', kind: 'worker_assigned', attempt: 2, at: 300 });

        // delegation_events：event_id 原样保留；workitem_id 由 delegation.parent_workitem_id 映射
        expect(w1[3]).toMatchObject({
            eventId: 'ev-1',
            workId: 'w1',
            kind: 'review-request',
            actor: null,
            attempt: 1,
            workitemId: 'u1',
            replyTo: null,
            artifactVersion: 2,
            at: 161,
            data: { note: '请审' },
        });
        expect(w1[4]).toMatchObject({
            eventId: 'ev-2',
            kind: 'review-approved',
            workitemId: 'u1',
            replyTo: 'ev-1',
            artifactVersion: 2,
            at: 162,
            data: null,
        });

        // flow_events：kind 加 flow. 前缀，字段进 data JSON（event_id 为 null）
        const flow = w1[5]!;
        expect(flow).toMatchObject({
            eventId: null,
            workId: 'w1',
            kind: 'flow.advance',
            actor: 'human',
            attempt: 0,
            workitemId: null,
            replyTo: null,
            artifactVersion: null,
            at: 110,
        });
        expect(flow.data).toEqual({ from: 'dev', to: 'verify', flowId: 'dev' });

        const w2 = store.listWorkEvents('w2');
        expect(w2.map((event) => event.kind)).toEqual([
            'worker_assigned',
            'worker_expired',
            'worker_assigned',
            'worker_revoked',
            'flow.switch',
        ]);
        expect(w2[1]).toMatchObject({ kind: 'worker_expired', actor: 'system', attempt: 1, at: 70 });
        expect(w2[3]).toMatchObject({ kind: 'worker_revoked', actor: 'system', attempt: 2, at: 120 });
        expect(w2[4]).toMatchObject({ eventId: null, kind: 'flow.switch', actor: 'bot', attempt: 0, at: 80 });
        expect(w2[4]?.data).toEqual({
            from: 'dev',
            to: '__assess__',
            flowId: 'dev',
            reason: '模板变更',
        });
        // 总共 6 + 5 条事件（flow 事件 event_id 为 NULL 不撞唯一约束）
        expect(w1.length + w2.length).toBe(11);
    });

    it('幂等：重跑 up 事件 / Work 行 / review 投影一字不变，done 仍为 true', () => {
        const { store, rt, migration } = setup();
        migration.up(rt);
        const snapshot = (): string =>
            JSON.stringify({
                works: store.listWorks(),
                w1: store.listWorkEvents('w1'),
                w2: store.listWorkEvents('w2'),
            });
        const before = snapshot();
        migration.up(rt);
        expect(snapshot()).toBe(before);
        expect(migration.done(rt)).toBe(true);
        store.db.close();
    });
});
