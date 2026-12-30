// delegation-review-state-migration.test.ts —— 迁移 154（2026-12-29，Work #256 u1）：
//   · work_delegations 收成 C1 薄叠加：删 parent_work_id / child_task_id / parent_batch_id /
//     child_batch_id / summary；新增 review_state；唯一键改 (lease_id, request_id)（Lease 1:N）；
//   · 历史 status=active 的死记录逐条按「事件 + 交付 + 租约终态」修正 review_state；
//   · work_delegation_events 原样保留（审计历史）；幂等。
import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

import { TEST_PROJECT_ID, applyWorkNaming, openTestStore, rewindWorkNaming, seedBot } from './test-store';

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

type Store = ReturnType<typeof openTestStore>;

function seedLease(
    store: Store,
    input: { id: string; workId: string; sessionId: string; status: string; token?: number },
): void {
    const now = 1_000;
    store.db
        .prepare(
            'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, ' +
                'status, heartbeat_at, expires_at, created_at, updated_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
            input.id,
            input.workId,
            'bot-parent',
            `bot-${input.id}`,
            input.sessionId,
            input.token ?? 1,
            input.status,
            now,
            now + 600_000,
            now,
            now,
            input.status === 'active' ? null : now,
        );
}

/** 把 work_delegations 还原成迁移 154 之前的旧形态（openTestStore 已跑过 154） */
function rewindDelegations(store: Store): void {
    store.db.exec('DROP TABLE IF EXISTS work_delegations');
    store.db.exec(`
        CREATE TABLE work_delegations (
            id TEXT PRIMARY KEY,
            parent_task_id TEXT NOT NULL,
            parent_batch_id TEXT,
            parent_workitem_id TEXT,
            child_task_id TEXT,
            child_batch_id TEXT,
            request_id TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1,
            attempt INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'creating',
            summary TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            lease_id TEXT,
            UNIQUE (parent_task_id, request_id)
        )
    `);
}

function seedOldDelegation(
    store: Store,
    input: {
        id: string;
        workId: string;
        sessionId: string;
        leaseId: string;
        requestId: string;
        parentWorkItemId?: string | null;
        status?: string;
        attempt?: number;
    },
): void {
    store.db
        .prepare(
            'INSERT INTO work_delegations (id, parent_task_id, parent_batch_id, parent_workitem_id, child_task_id, ' +
                'child_batch_id, request_id, revision, attempt, status, summary, created_at, updated_at, lease_id) ' +
                'VALUES (?,?,?,?,?,?,?,1,?,?,NULL,?,?,?)',
        )
        .run(
            input.id,
            input.workId,
            null,
            input.parentWorkItemId ?? null,
            input.sessionId,
            null,
            input.requestId,
            input.attempt ?? 1,
            input.status ?? 'active',
            1_000,
            2_000,
            input.leaseId,
        );
}

function seedEvent(
    store: Store,
    input: { eventId: string; delegationId: string; kind: string; attempt?: number },
): void {
    store.db
        .prepare(
            'INSERT INTO work_delegation_events (event_id, delegation_id, parent_task_id, kind, reply_to, artifact_version, attempt, at, data) ' +
                'VALUES (?,?,?,?,NULL,NULL,?,?,NULL)',
        )
        .run(input.eventId, input.delegationId, 'task-w', input.kind, input.attempt ?? 1, 1_500);
}

describe('迁移 154 delegation-review-state', () => {
    function setup() {
        const store = openTestStore(':memory:');
        const rt = runtimeOf(store);
        const migration = migrations.find((item) => item.id === 'delegation-review-state');
        expect(migration).toBeDefined();
        if (migration === undefined) throw new Error('missing migration');
        rewindDelegations(store);

        // Work + WorkItem（交付判据：deliverable 非空且不是 153 历史回填占位）
        store.saveWork({
            id: 'task-w',
            title: 'Work',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
            ownerBotId: null,
        });
        store.db
            .prepare(
                'INSERT INTO work_items (work_id, id, number, workitem, source_message_id, status, seq, created_at, updated_at, deliverable, receipt) ' +
                    "VALUES ('task-w','u1',1,'已交付但没请审','', 'done', 1, 1, 1, ?, '')",
            )
            .run('真正的交付正文（非历史回填）');
        store.db
            .prepare(
                'INSERT INTO work_items (work_id, id, number, workitem, source_message_id, status, seq, created_at, updated_at, deliverable, receipt) ' +
                    "VALUES ('task-w','u2',2,'只有历史回填占位','', 'done', 2, 1, 1, ?, '')",
            )
            .run('（历史回填）迁移 153 legacy-work-migrate：旧 WorkItem 未记录交付正文');
        // 154 是历史迁移（期望 156 形态的 work_items.task_id）：种完数据后摆回 156 命名
        rewindWorkNaming(store);

        // 租约：一条 expired（旧死 active 委派挂它）、一条 released（交付那条）、一条 active（在办）
        seedLease(store, { id: 'wl-expired', workId: 'task-w', sessionId: 'sess-expired', status: 'expired' });
        seedLease(store, { id: 'wl-released', workId: 'task-w', sessionId: 'sess-released', status: 'released' });
        seedLease(store, { id: 'wl-active', workId: 'task-w', sessionId: 'sess-active', status: 'active' });

        return { store, rt, migration };
    }

    it('重建表：删重复/空列、加 review_state、唯一 (lease_id, request_id)；事件表原样保留', () => {
        const { store, rt, migration } = setup();
        seedOldDelegation(store, {
            id: 'dlg-1',
            workId: 'task-w',
            sessionId: 'sess-released',
            leaseId: 'wl-released',
            requestId: 'req-1',
            parentWorkItemId: 'u1',
            status: 'active',
        });
        seedEvent(store, { eventId: 'ev-1', delegationId: 'dlg-1', kind: 'review-request' });
        expect(migration.done(rt)).toBe(false);
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);
        applyWorkNaming(store);

        const cols = rt.columns('work_delegations');
        for (const gone of [
            'parent_task_id',
            'child_task_id',
            'parent_batch_id',
            'child_batch_id',
            'summary',
            'status',
        ]) {
            expect(cols.has(gone)).toBe(false);
        }
        for (const kept of [
            'id',
            'lease_id',
            'parent_workitem_id',
            'request_id',
            'revision',
            'attempt',
            'review_state',
            'created_at',
            'updated_at',
        ]) {
            expect(cols.has(kept)).toBe(true);
        }
        // 事件表未动
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM work_delegation_events').get()).toEqual({ n: 1 });
        const row = store.db.prepare('SELECT * FROM work_delegations WHERE id = ?').get('dlg-1') as Record<
            string,
            unknown
        >;
        expect(row['lease_id']).toBe('wl-released');
        expect(row['parent_workitem_id']).toBe('u1');
        expect(row['request_id']).toBe('req-1');
        // 有 review-request 事件 → pending
        expect(row['review_state']).toBe('pending');
    });

    it('数据修正：事件定态 / 0 事件 + 租约终态 + 无交付 → abandoned / 有交付 → not_requested / 租约 active → not_requested', () => {
        const { store, rt, migration } = setup();
        // 1) reject → review-approved = approved
        seedOldDelegation(store, {
            id: 'dlg-approved',
            workId: 'task-w',
            sessionId: 'sess-expired',
            leaseId: 'wl-expired',
            requestId: 'req-approved',
            status: 'active',
        });
        seedEvent(store, { eventId: 'ev-a1', delegationId: 'dlg-approved', kind: 'reject' });
        seedEvent(store, { eventId: 'ev-a2', delegationId: 'dlg-approved', kind: 'review-approved' });
        // 2) reject → review-request = pending
        seedOldDelegation(store, {
            id: 'dlg-pending',
            workId: 'task-w',
            sessionId: 'sess-expired',
            leaseId: 'wl-expired',
            requestId: 'req-pending',
            status: 'active',
        });
        seedEvent(store, { eventId: 'ev-p1', delegationId: 'dlg-pending', kind: 'reject' });
        seedEvent(store, { eventId: 'ev-p2', delegationId: 'dlg-pending', kind: 'review-request' });
        // 3) 0 事件 + 租约终态 + 无交付（历史回填占位不算交付）→ abandoned
        seedOldDelegation(store, {
            id: 'dlg-dead',
            workId: 'task-w',
            sessionId: 'sess-expired',
            leaseId: 'wl-expired',
            requestId: 'req-dead',
            parentWorkItemId: 'u2',
            status: 'active',
        });
        // 4) 0 事件 + 租约终态 + 真交付 → not_requested（显式映射；不是 abandoned）
        seedOldDelegation(store, {
            id: 'dlg-delivered',
            workId: 'task-w',
            sessionId: 'sess-released',
            leaseId: 'wl-released',
            requestId: 'req-delivered',
            parentWorkItemId: 'u1',
            status: 'active',
        });
        // 5) 已 merged 的历史 settled → merged
        seedOldDelegation(store, {
            id: 'dlg-merged',
            workId: 'task-w',
            sessionId: 'sess-released',
            leaseId: 'wl-released',
            requestId: 'req-merged',
            status: 'settled',
        });
        seedEvent(store, { eventId: 'ev-m1', delegationId: 'dlg-merged', kind: 'review-request' });
        seedEvent(store, { eventId: 'ev-m2', delegationId: 'dlg-merged', kind: 'review-approved' });
        seedEvent(store, { eventId: 'ev-m3', delegationId: 'dlg-merged', kind: 'merged' });
        seedEvent(store, { eventId: 'ev-m4', delegationId: 'dlg-merged', kind: 'reclaimed' });
        // 6) 有请求无结论就回收 → abandoned（回收封口；迟到事件不改）
        seedOldDelegation(store, {
            id: 'dlg-abandoned',
            workId: 'task-w',
            sessionId: 'sess-released',
            leaseId: 'wl-released',
            requestId: 'req-abandoned',
            status: 'settled',
        });
        seedEvent(store, { eventId: 'ev-x1', delegationId: 'dlg-abandoned', kind: 'review-request' });
        seedEvent(store, { eventId: 'ev-x2', delegationId: 'dlg-abandoned', kind: 'reclaimed' });
        seedEvent(store, { eventId: 'ev-x3', delegationId: 'dlg-abandoned', kind: 'review-request' });
        // 7) 租约 active + 0 事件 → not_requested
        seedOldDelegation(store, {
            id: 'dlg-active',
            workId: 'task-w',
            sessionId: 'sess-active',
            leaseId: 'wl-active',
            requestId: 'req-active',
            status: 'active',
        });

        migration.up(rt);
        const stateOf = (id: string): string => {
            const row = store.db.prepare('SELECT review_state FROM work_delegations WHERE id = ?').get(id) as {
                review_state: string;
            };
            return row.review_state;
        };
        expect(stateOf('dlg-approved')).toBe('approved');
        expect(stateOf('dlg-pending')).toBe('pending');
        expect(stateOf('dlg-dead')).toBe('abandoned');
        expect(stateOf('dlg-delivered')).toBe('not_requested');
        expect(stateOf('dlg-merged')).toBe('merged');
        expect(stateOf('dlg-abandoned')).toBe('abandoned');
        expect(stateOf('dlg-active')).toBe('not_requested');
        // 行数不丢
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM work_delegations').get()).toEqual({ n: 7 });
    });

    it('Lease 1:N：同一租约挂多条委派（不同 requestId）；同 (lease_id, request_id) 被唯一约束拦', () => {
        const { store, rt, migration } = setup();
        seedOldDelegation(store, {
            id: 'dlg-a',
            workId: 'task-w',
            sessionId: 'sess-released',
            leaseId: 'wl-released',
            requestId: 'req-a',
        });
        seedOldDelegation(store, {
            id: 'dlg-b',
            workId: 'task-w',
            sessionId: 'sess-released',
            leaseId: 'wl-released',
            requestId: 'req-b',
        });
        migration.up(rt);
        const rows = store.db.prepare('SELECT id, lease_id, request_id FROM work_delegations ORDER BY id').all();
        expect(rows).toEqual([
            { id: 'dlg-a', lease_id: 'wl-released', request_id: 'req-a' },
            { id: 'dlg-b', lease_id: 'wl-released', request_id: 'req-b' },
        ]);
        // 同 (lease_id, request_id) 再插一条 → UNIQUE 拦（lease 本身没有唯一约束）
        expect(() =>
            store.db
                .prepare(
                    'INSERT INTO work_delegations (id, lease_id, parent_workitem_id, request_id, revision, attempt, review_state, created_at, updated_at) ' +
                        "VALUES ('dlg-c','wl-released',NULL,'req-a',1,1,'not_requested',1,1)",
                )
                .run(),
        ).toThrow(/UNIQUE/);
    });

    it('幂等：重跑 up 无变化；done 由 false 变 true', () => {
        const { store, rt, migration } = setup();
        seedOldDelegation(store, {
            id: 'dlg-1',
            workId: 'task-w',
            sessionId: 'sess-released',
            leaseId: 'wl-released',
            requestId: 'req-1',
        });
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);
        applyWorkNaming(store);
        const before = JSON.stringify(store.db.prepare('SELECT * FROM work_delegations ORDER BY id').all());
        migration.up(rt);
        expect(JSON.stringify(store.db.prepare('SELECT * FROM work_delegations ORDER BY id').all())).toBe(before);
    });
});

describe('fencing 与迟到评审边界（执行写入受 fencing 保护；评审不因租约终态被拒）', () => {
    it('租约 revoked 后：worker 带旧 token 写交付被拒；委派仍可记迟到评审（review_state 照常过渡）', () => {
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'bot-parent', type: 'project', domainId: TEST_PROJECT_ID });
        store.saveWork({
            id: 'task-fence',
            title: 'fence',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
            ownerBotId: 'bot-parent',
        });
        const item = store.saveWorkItem({ workId: 'task-fence', workitem: '交付', status: 'open' });
        // 执行事实：acquire 租约（token=1）
        const lease = store.acquireWorkerLease({ workId: 'task-fence', parentBotId: 'bot-parent' });
        expect(lease.fencingToken).toBe(1);
        // 委派挂同一张租约（Lease 1:N）：先一条，同 (lease_id, request_id) 幂等
        const inserted = store.insertDelegation({ id: 'dlg-f1', leaseId: lease.id, requestId: 'rq-1' });
        expect(inserted.created).toBe(true);
        expect(inserted.row.parentWorkId).toBe('task-fence');
        expect(inserted.row.childWorkId).toBe(lease.sessionId);
        expect(inserted.row.attempt).toBe(1);
        const again = store.insertDelegation({ id: 'dlg-f2', leaseId: lease.id, requestId: 'rq-1' });
        expect(again.created).toBe(false);
        expect(again.row.id).toBe('dlg-f1');
        // 另一条委派（同租约不同 requestId）→ 1:N 允许
        expect(store.insertDelegation({ id: 'dlg-f3', leaseId: lease.id, requestId: 'rq-2' }).created).toBe(true);

        // 执行写入：正确 token 可写；错 token 被 fencing 拒
        expect(() =>
            store.writeWorkerOutput({
                workId: 'task-fence',
                workitemId: item.id,
                workerBotId: lease.workerBotId,
                fencingToken: 99,
                deliverable: 'x',
            }),
        ).toThrow(/fencing token/);
        store.writeWorkerOutput({
            workId: 'task-fence',
            workitemId: item.id,
            workerBotId: lease.workerBotId,
            fencingToken: lease.fencingToken,
            deliverable: '交付正文',
            receipt: '回执',
        });
        // 子请审（review_state → pending）
        store.appendDelegationEvent({
            eventId: 'ev-f1',
            delegationId: 'dlg-f1',
            parentWorkId: 'task-fence',
            kind: 'review-request',
            attempt: 1,
            at: 10,
            reviewState: 'pending',
        });
        expect(store.delegationOf('dlg-f1')?.reviewState).toBe('pending');

        // 租约被回收（revoked）→ 执行写入彻底被拒（fencing 只护执行）
        store.revokeWorkerLease({ leaseId: lease.id });
        expect(() =>
            store.writeWorkerOutput({
                workId: 'task-fence',
                workitemId: item.id,
                workerBotId: lease.workerBotId,
                fencingToken: lease.fencingToken,
                deliverable: '想改',
            }),
        ).toThrow(/没有 active 租约|租约/);
        // 但已有交付的迟到评审照常记录（不因租约终态被拒）
        const late = store.appendDelegationEvent({
            eventId: 'ev-f2',
            delegationId: 'dlg-f1',
            parentWorkId: 'task-fence',
            kind: 'review-approved',
            attempt: 1,
            at: 20,
            reviewState: 'approved',
        });
        expect(late.created).toBe(true);
        expect(store.delegationOf('dlg-f1')?.reviewState).toBe('approved');
        // 同一事件重放：幂等命中，不改评审态
        const replayEvent = store.appendDelegationEvent({
            eventId: 'ev-f2',
            delegationId: 'dlg-f1',
            parentWorkId: 'task-fence',
            kind: 'review-approved',
            attempt: 1,
            at: 20,
            reviewState: 'pending',
        });
        expect(replayEvent.created).toBe(false);
        expect(store.delegationOf('dlg-f1')?.reviewState).toBe('approved');
    });
});
