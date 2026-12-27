// worker-leases.test.ts —— worker 租约（批 11 / u42）的存储层契约。
//
// 设计：docs/plans/2026-12-27-worker-lease.md §2–§5（PR-A）。钉（§8 验收要点）：
//   1. acquire：建 worker bot（origin=worker · parent_bot_id 对）+ lease + assignee 同步 + token=1；同 workitem 二次 acquire 被拒
//   2. heartbeat：有效 token 续期；错 token 被拒
//   3. 过期：expires_at 过了读 → expired；重新 acquire → token=2，旧 token 失效
//   4. fencing：旧 token 写 deliverable 被拒；新 token 可写
//   5. release / revoke：状态与 assignee 清理正确
//   6. Session 1:1：active lease 一个 session_id（= worker bot 的 domain_id）；worker 不建 task 账本
//   7. 迁移 148：空库有表 / 列 / 唯一 active 索引；幂等

import { describe, expect, it } from 'vitest';

import { migrations } from '@diy-agent/migration';

import { TEST_PROJECT_ID, openTestStore, seedBot } from './test-store';

function setup() {
    const store = openTestStore(':memory:');
    store.saveTask({
        id: 't1',
        title: '任务一',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        pinnedAt: null,
    });
    seedBot(store, { id: 'owner-bot', type: 'task', domainId: 't1' });
    store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();
    store.saveBatch({ taskId: 't1', title: '一批' });
    const workitem = store.saveWorkItem({ taskId: 't1', workitem: '实现 worker 租约', status: 'open' });
    return { store, workitem };
}

describe('worker 租约（acquire / heartbeat / 过期 / fencing / release / revoke）', () => {
    it('acquire：建 worker bot（origin=worker · parent_bot_id）+ lease + assignee 同步 + token=1', () => {
        const { store, workitem } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });

        expect(lease.status).toBe('active');
        expect(lease.workId).toBe('t1');
        expect(lease.workitemId).toBe(workitem.id);
        expect(lease.parentBotId).toBe('owner-bot');
        expect(lease.fencingToken).toBe(1);
        expect(lease.expiresAt).toBeGreaterThan(lease.heartbeatAt);

        const bot = store.db
            .prepare('SELECT type, origin, parent_bot_id, domain_id FROM agent_bots WHERE id = ?')
            .get(lease.workerBotId) as Record<string, unknown>;
        expect(bot).toEqual({
            type: 'worker',
            origin: 'worker',
            parent_bot_id: 'owner-bot',
            domain_id: lease.sessionId,
        });

        // assignee 同步
        expect(store.workItemOf('t1', workitem.id)?.assigneeBotId).toBe(lease.workerBotId);

        // Session 1:1：一个 session_id；worker 不建 task 账本（没有 task 行 / 没有批 / 没有 workitem）
        expect(lease.sessionId).not.toBe('');
        expect(store.taskOf(lease.sessionId)).toBeUndefined();
        expect(store.listBatches(lease.sessionId)).toEqual([]);
        expect(store.listWorkItems(lease.sessionId)).toEqual([]);
        // worker 的 Session 不是侧栏房间（listChats 只投影 project / task / assistant）
        expect(store.listChats().some((chat) => chat.id === lease.sessionId)).toBe(false);

        // 同 workitem 第二次 acquire 被拒
        expect(() => store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id })).toThrow(/已有 active 租约/);
    });

    it('heartbeat：有效 token 续期；错 token 被拒', () => {
        const { store, workitem } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });
        // 把心跳推回过去（expires_at 仍在未来，所以还没过期）
        store.db
            .prepare('UPDATE work_worker_leases SET heartbeat_at = 1, expires_at = ? WHERE id = ?')
            .run(Date.now() + 1000, lease.id);

        const renewed = store.heartbeatWorkerLease({
            leaseId: lease.id,
            token: lease.fencingToken,
            callerBotId: lease.workerBotId,
        });
        expect(renewed.expiresAt).toBeGreaterThan(Date.now() + 60_000);
        expect(renewed.heartbeatAt).toBeGreaterThan(1);

        expect(() =>
            store.heartbeatWorkerLease({ leaseId: lease.id, token: 999, callerBotId: lease.workerBotId }),
        ).toThrow(/fencing token 不匹配/);

        // 别的 worker（另一张租约的持有者）不能替它心跳
        const otherItem = store.saveWorkItem({ taskId: 't1', workitem: '另一条', status: 'open' });
        const otherLease = store.acquireWorkerLease({ workId: 't1', workitemId: otherItem.id });
        expect(() =>
            store.heartbeatWorkerLease({
                leaseId: lease.id,
                token: lease.fencingToken,
                callerBotId: otherLease.workerBotId,
            }),
        ).toThrow(/不是租约 .* 的持有者/);
    });

    it('过期：过了 expires_at 读 → expired；重新 acquire → token=2，旧 token 失效', () => {
        const { store, workitem } = setup();
        const first = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });
        store.db.prepare('UPDATE work_worker_leases SET expires_at = 1 WHERE id = ?').run(first.id);

        const leases = store.listWorkerLeases({ workId: 't1' });
        expect(leases[0]?.status).toBe('expired');
        expect(store.workItemOf('t1', workitem.id)?.assigneeBotId).toBeNull();

        const second = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });
        expect(second.fencingToken).toBe(2);
        expect(second.workerBotId).not.toBe(first.workerBotId);
        expect(second.sessionId).not.toBe(first.sessionId);
        expect(store.workItemOf('t1', workitem.id)?.assigneeBotId).toBe(second.workerBotId);

        // 旧 token 心跳 / 写都失效
        expect(() => store.heartbeatWorkerLease({ leaseId: first.id, token: 1 })).toThrow(/租约已过期|已结束/);
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: first.workerBotId,
                fencingToken: first.fencingToken,
                deliverable: '旧 worker 的交付',
            }),
        ).toThrow(/已被回收|已由别的 worker 接管|fencing token/);

        // 新 token 可写
        const written = store.writeWorkerOutput({
            workId: 't1',
            workitemId: workitem.id,
            workerBotId: second.workerBotId,
            fencingToken: second.fencingToken,
            deliverable: '新 worker 的交付',
            receipt: '改了 src/x.ts，测试全绿',
        });
        expect(written.deliverable).toBe('新 worker 的交付');
        expect(written.receipt).toBe('改了 src/x.ts，测试全绿');
        const item = store.workItemOf('t1', workitem.id);
        expect(item?.deliverable).toBe('新 worker 的交付');
        expect(item?.receipt).toBe('改了 src/x.ts，测试全绿');
    });

    it('fencing：同租约但错 token 写被拒；对 token 写通过并保留 assignee', () => {
        const { store, workitem } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: lease.workerBotId,
                fencingToken: lease.fencingToken + 1,
                deliverable: 'x',
            }),
        ).toThrow(/fencing token/);

        const written = store.writeWorkerOutput({
            workId: 't1',
            workitemId: workitem.id,
            workerBotId: lease.workerBotId,
            fencingToken: lease.fencingToken,
            deliverable: '交付 v1',
        });
        expect(written.assigneeBotId).toBe(lease.workerBotId);
        expect(store.workItemOf('t1', workitem.id)?.assigneeBotId).toBe(lease.workerBotId);
    });

    it('release / revoke：状态与 assignee 清理正确；worker 不能 revoke；revoke 后可重派（token=2）', () => {
        const { store, workitem } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });

        const released = store.releaseWorkerLease({
            leaseId: lease.id,
            token: lease.fencingToken,
            callerBotId: lease.workerBotId,
        });
        expect(released.status).toBe('released');
        expect(released.endedAt).not.toBeNull();
        expect(store.workItemOf('t1', workitem.id)?.assigneeBotId).toBeNull();
        // 释放后再 release 被拒
        expect(() => store.releaseWorkerLease({ leaseId: lease.id })).toThrow(/已结束/);

        const second = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });
        expect(second.fencingToken).toBe(2);

        // worker 不能 revoke
        expect(() =>
            store.revokeWorkerLease({ leaseId: second.id, callerBotId: second.workerBotId, reason: '想自己撤' }),
        ).toThrow(/worker 不能 revoke/);

        const revoked = store.revokeWorkerLease({ leaseId: second.id, callerBotId: 'owner-bot', reason: '重派' });
        expect(revoked.status).toBe('revoked');
        expect(revoked.endedAt).not.toBeNull();
        expect(store.workItemOf('t1', workitem.id)?.assigneeBotId).toBeNull();

        const third = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });
        expect(third.fencingToken).toBe(3);
    });

    it('先单级：worker 不能再 acquire；done 的 workitem 不能再派', () => {
        const { store, workitem } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });
        expect(() =>
            store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id, parentBotId: lease.workerBotId }),
        ).toThrow(/worker 不能再派 worker/);

        const second = store.saveWorkItem({ taskId: 't1', workitem: '已完成的条目', status: 'done' });
        expect(() => store.acquireWorkerLease({ workId: 't1', workitemId: second.id })).toThrow(/不能再派 worker 租约/);
    });

    it('不同 task 的同名 workitem（都叫 u1）互不冲突（唯一 active 按 work_id + workitem_id）', () => {
        const { store, workitem } = setup();
        store.saveTask({
            id: 't2',
            title: '任务二',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        seedBot(store, { id: 'owner-bot-2', type: 'task', domainId: 't2' });
        store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot-2' WHERE id = 't2'").run();
        const item2 = store.saveWorkItem({ taskId: 't2', workitem: '另一任务的条目', status: 'open' });

        const a = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });
        const b = store.acquireWorkerLease({ workId: 't2', workitemId: item2.id });
        expect(a.fencingToken).toBe(1);
        expect(b.fencingToken).toBe(1);
        expect(a.workerBotId).not.toBe(b.workerBotId);
    });

    it('reclaimExpired：显式跑一遍过期懒判', () => {
        const { store, workitem } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1', workitemId: workitem.id });
        store.db.prepare('UPDATE work_worker_leases SET expires_at = 1 WHERE id = ?').run(lease.id);
        const out = store.reclaimExpiredWorkerLeases({ workId: 't1' });
        expect(out.expired).toBe(1);
        expect(out.leases[0]?.id).toBe(lease.id);
        expect(store.reclaimExpiredWorkerLeases({ workId: 't1' }).expired).toBe(0);
    });
});

describe('迁移 148-worker-leases', () => {
    it('空库有 work_worker_leases + work_items 三列；唯一 active 索引兜底并发；幂等', () => {
        const store = openTestStore(':memory:');
        const hasTable = (name: string): boolean =>
            store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
            undefined;
        const columns = (table: string): Set<string> =>
            new Set(
                (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
            );
        expect(hasTable('work_worker_leases')).toBe(true);
        expect(columns('work_items').has('assignee_bot_id')).toBe(true);
        expect(columns('work_items').has('deliverable')).toBe(true);
        expect(columns('work_items').has('receipt')).toBe(true);

        // 唯一 active 索引：同一 (work_id, workitem_id) 不能插两条 active
        store.db
            .prepare(
                'INSERT INTO work_worker_leases (id, work_id, workitem_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at) ' +
                    "VALUES ('wl-a', 't1', 'u1', 'p', 'w1', 's1', 1, 'active', 1, 2, 1, 1)",
            )
            .run();
        expect(() =>
            store.db
                .prepare(
                    'INSERT INTO work_worker_leases (id, work_id, workitem_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at) ' +
                        "VALUES ('wl-b', 't1', 'u1', 'p', 'w2', 's2', 2, 'active', 1, 2, 1, 1)",
                )
                .run(),
        ).toThrow(/UNIQUE/);

        // 幂等：再跑一遍 up 不报错
        const migration = migrations.find((item) => item.id === 'worker-leases');
        expect(migration).toBeDefined();
        if (migration === undefined) return;
        const rt = {
            db: store.db,
            hasTable: (name: string) =>
                store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
                undefined,
            columns,
            transaction: <T>(fn: () => T): T => fn(),
            log: () => undefined,
        } as unknown as Parameters<typeof migration.up>[0];
        expect(migration.done(rt)).toBe(true);
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);
    });
});
