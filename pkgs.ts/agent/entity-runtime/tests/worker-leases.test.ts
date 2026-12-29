// worker-leases.test.ts —— worker 租约的存储层契约（批 11 / u42；u78 改 Work 级）。
//
// 设计：docs/plans/2026-12-27-worker-lease.md §2–§5（PR-A）。u78 起租约一律 **Work 级**（没有 workitem_id）：
//   1. acquire：建 worker bot（origin=worker · parent_bot_id 对）+ lease + token=1；同 Work 二次 acquire 被拒；
//      不写 work_items.assignee_bot_id
//   2. heartbeat：有效 token 续期；错 token 被拒
//   3. 过期：expires_at 过了读 → expired；重新 acquire → token=2，旧 token 失效
//   4. fencing：旧 token 写 deliverable 被拒；新 token 可写该 Work 的任意 WorkItem
//   5. release / revoke：状态正确；worker 不能 revoke；revoke 后可重派（token=3）
//   6. Session 1:1：active lease 一个 session_id（= worker bot 的 domain_id）；worker 不建 task 账本
//   7. 迁移 148 + 153：空库有表 / 无 workitem_id / 唯一 active 按 work_id；幂等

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
    seedBot(store, { id: 'owner-bot', type: 'project', domainId: 't1' });
    store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();
    const workitem = store.saveWorkItem({ taskId: 't1', workitem: '实现 worker 租约', status: 'open' });
    return { store, workitem };
}

describe('worker 租约（acquire / heartbeat / 过期 / fencing / release / revoke）', () => {
    it('acquire：建 worker bot（origin=worker · parent_bot_id）+ lease + token=1；不写 assignee', () => {
        const { store, workitem } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1' });

        expect(lease.status).toBe('active');
        expect(lease.workId).toBe('t1');
        expect(lease.parentBotId).toBe('owner-bot');
        expect(lease.fencingToken).toBe(1);
        expect(lease.expiresAt).toBeGreaterThan(lease.heartbeatAt);
        // u78：租约是 Work 级 —— 没有 workitemId 字段（列已删）
        expect('workitemId' in lease).toBe(false);

        const bot = store.db
            .prepare('SELECT type, parent_bot_id, domain_id FROM agent_bots WHERE id = ?')
            .get(lease.workerBotId) as Record<string, unknown>;
        expect(bot).toEqual({
            type: 'worker',
            parent_bot_id: 'owner-bot',
            domain_id: lease.sessionId,
        });

        // 整 Work 租约不写某条 WorkItem 的 assignee
        expect(store.workItemOf('t1', workitem.id)?.assigneeBotId).toBeNull();

        // Session 1:1：一个 session_id；worker 不建 task 账本（没有 task 行 / 没有 workitem）
        expect(lease.sessionId).not.toBe('');
        expect(store.taskOf(lease.sessionId)).toBeUndefined();
        expect(store.listWorkItems(lease.sessionId)).toEqual([]);
        // worker 的 Session 不是侧栏房间（listChats 只投影 project / task / assistant）
        expect(store.listChats().some((chat) => chat.id === lease.sessionId)).toBe(false);

        // 同 Work 第二次 acquire 被拒（一个 Work 只有一张 active 租约）
        expect(() => store.acquireWorkerLease({ workId: 't1' })).toThrow(/已有 active 租约/);

        // worker 会话投影（title = Work 标题）
        const chat = store.workerChatOf(lease.sessionId);
        expect(chat?.type).toBe('worker');
        expect(chat?.data['workId']).toBe('t1');
        expect('workitemId' in (chat?.data ?? {})).toBe(false);
    });

    it('heartbeat：有效 token 续期；错 token 被拒', () => {
        const { store } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1' });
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
        store.saveTask({
            id: 't1-other',
            title: '另一任务',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        seedBot(store, { id: 'owner-bot-x', type: 'project', domainId: 't1-other' });
        store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot-x' WHERE id = 't1-other'").run();
        const otherLease = store.acquireWorkerLease({ workId: 't1-other' });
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
        const first = store.acquireWorkerLease({ workId: 't1' });
        store.db.prepare('UPDATE work_worker_leases SET expires_at = 1 WHERE id = ?').run(first.id);

        const leases = store.listWorkerLeases({ workId: 't1' });
        expect(leases[0]?.status).toBe('expired');

        const second = store.acquireWorkerLease({ workId: 't1' });
        expect(second.fencingToken).toBe(2);
        expect(second.workerBotId).not.toBe(first.workerBotId);
        expect(second.sessionId).not.toBe(first.sessionId);

        // 旧 token 心跳 / 写都失效（新的租约已接管）
        expect(() => store.heartbeatWorkerLease({ leaseId: first.id, token: 1 })).toThrow(/接管/);
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: first.workerBotId,
                fencingToken: first.fencingToken,
                deliverable: '旧 worker 的交付',
            }),
        ).toThrow(/已被回收|已由别的 worker 接管|fencing token/);

        // 新 token 可写（租约覆盖整个 Work → 写其中任意 WorkItem）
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

    it('expired 可补写（#259 u3）：同 Work 没被重新 acquire / revoke → 原 worker 旧 token 仍可写（记 warn）', () => {
        const warnings: string[] = [];
        const store = openTestStore(':memory:', {
            onLeaseWarn: (message) => warnings.push(message),
        });
        store.saveTask({
            id: 't1',
            title: '任务一',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        seedBot(store, { id: 'owner-bot', type: 'project', domainId: 't1' });
        store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();
        const workitem = store.saveWorkItem({ taskId: 't1', workitem: '交付', status: 'open' });

        const lease = store.acquireWorkerLease({ workId: 't1' });
        // 失联过期（宿主不在了）—— 没有重新 acquire、没有 revoke
        store.db.prepare('UPDATE work_worker_leases SET expires_at = 1 WHERE id = ?').run(lease.id);
        expect(store.listWorkerLeases({ workId: 't1' })[0]?.status).toBe('expired');

        const written = store.writeWorkerOutput({
            workId: 't1',
            workitemId: workitem.id,
            workerBotId: lease.workerBotId,
            fencingToken: lease.fencingToken,
            deliverable: '过期后补上的交付',
            receipt: '证据：测试全绿',
        });
        expect(written.deliverable).toBe('过期后补上的交付');
        expect(store.workItemOf('t1', workitem.id)?.deliverable).toBe('过期后补上的交付');
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toMatch(/expired.*补写/);
        // 补写不改变租约状态（仍是 expired）
        expect(store.listWorkerLeases({ workId: 't1' })[0]?.status).toBe('expired');
    });

    it('revoked / released 不可补写（#259 u3）：被收回 / 已释放都 fencing 拒', () => {
        const { store, workitem } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1' });
        store.revokeWorkerLease({ leaseId: lease.id, callerBotId: 'owner-bot', reason: '回收' });
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: lease.workerBotId,
                fencingToken: lease.fencingToken,
                deliverable: '被回收后不该写进去',
            }),
        ).toThrow(/已被回收|revoked/);
        expect(store.workItemOf('t1', workitem.id)?.deliverable ?? '').toBe('');

        const second = store.acquireWorkerLease({ workId: 't1' });
        store.releaseWorkerLease({ leaseId: second.id, token: second.fencingToken });
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: second.workerBotId,
                fencingToken: second.fencingToken,
                deliverable: '释放后不该写进去',
            }),
        ).toThrow(/已释放|released/);
    });

    it('heartbeat 续回 expired（#259 u1）：当前租约未被接管时 expired → active，过期时刻顺延', () => {
        const changes: string[] = [];
        const store = openTestStore(':memory:', { onLeaseChange: (workId) => changes.push(workId) });
        store.saveTask({
            id: 't1',
            title: '任务一',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        seedBot(store, { id: 'owner-bot', type: 'project', domainId: 't1' });
        store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();

        const lease = store.acquireWorkerLease({ workId: 't1' });
        store.db.prepare('UPDATE work_worker_leases SET expires_at = 1 WHERE id = ?').run(lease.id);
        // 读路径懒判成 expired
        expect(store.listWorkerLeases({ workId: 't1' })[0]?.status).toBe('expired');
        const before = changes.length;

        const revived = store.heartbeatWorkerLease({
            leaseId: lease.id,
            token: lease.fencingToken,
            callerBotId: lease.workerBotId,
        });
        expect(revived.status).toBe('active');
        expect(revived.endedAt).toBeNull();
        expect(revived.expiresAt).toBeGreaterThan(Date.now() + 60_000);
        expect(revived.fencingToken).toBe(lease.fencingToken);
        // 心跳不广播 lease.changed（即使续回 active）
        expect(changes.length).toBe(before);
    });

    it('fencing：错 token 写被拒；对 token 写通过，且整 Work 租约可写该 Work 任意条目', () => {
        const { store, workitem } = setup();
        const second = store.saveWorkItem({ taskId: 't1', workitem: '第二条', status: 'open' });
        const lease = store.acquireWorkerLease({ workId: 't1' });
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: lease.workerBotId,
                fencingToken: lease.fencingToken + 1,
                deliverable: 'x',
            }),
        ).toThrow(/fencing token/);

        store.writeWorkerOutput({
            workId: 't1',
            workitemId: workitem.id,
            workerBotId: lease.workerBotId,
            fencingToken: lease.fencingToken,
            deliverable: '交付 v1',
        });
        store.writeWorkerOutput({
            workId: 't1',
            workitemId: second.id,
            workerBotId: lease.workerBotId,
            fencingToken: lease.fencingToken,
            deliverable: '交付 v2',
        });
        expect(store.workItemOf('t1', workitem.id)?.deliverable).toBe('交付 v1');
        expect(store.workItemOf('t1', second.id)?.deliverable).toBe('交付 v2');
    });

    it('release / revoke：状态正确；worker 不能 revoke；revoke 后可重派（token=3）', () => {
        const { store } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1' });

        const released = store.releaseWorkerLease({
            leaseId: lease.id,
            token: lease.fencingToken,
            callerBotId: lease.workerBotId,
        });
        expect(released.status).toBe('released');
        expect(released.endedAt).not.toBeNull();
        // 释放后再 release 被拒
        expect(() => store.releaseWorkerLease({ leaseId: lease.id })).toThrow(/已结束/);

        const second = store.acquireWorkerLease({ workId: 't1' });
        expect(second.fencingToken).toBe(2);

        // worker 不能 revoke
        expect(() =>
            store.revokeWorkerLease({ leaseId: second.id, callerBotId: second.workerBotId, reason: '想自己撤' }),
        ).toThrow(/worker 不能 revoke/);

        const revoked = store.revokeWorkerLease({ leaseId: second.id, callerBotId: 'owner-bot', reason: '重派' });
        expect(revoked.status).toBe('revoked');
        expect(revoked.endedAt).not.toBeNull();

        const third = store.acquireWorkerLease({ workId: 't1' });
        expect(third.fencingToken).toBe(3);
    });

    it('先单级：worker 不能再 acquire；不同 task 互不冲突（token 各按自己的 Work 从 1 开始）', () => {
        const { store } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1' });
        // worker 不能再派 worker（同 Work 已有 active 也会被这个先拦住）
        expect(() => store.acquireWorkerLease({ workId: 't1', parentBotId: lease.workerBotId })).toThrow(
            /worker 不能再派 worker/,
        );

        store.saveTask({
            id: 't2',
            title: '任务二',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        seedBot(store, { id: 'owner-bot-2', type: 'project', domainId: 't2' });
        store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot-2' WHERE id = 't2'").run();
        const b = store.acquireWorkerLease({ workId: 't2' });
        expect(b.fencingToken).toBe(1);
        expect(b.workerBotId).not.toBe(lease.workerBotId);
    });

    it('reclaimExpired：显式跑一遍过期懒判', () => {
        const { store } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1' });
        store.db.prepare('UPDATE work_worker_leases SET expires_at = 1 WHERE id = ?').run(lease.id);
        const out = store.reclaimExpiredWorkerLeases({ workId: 't1' });
        expect(out.expired).toBe(1);
        expect(out.leases[0]?.id).toBe(lease.id);
        expect(store.reclaimExpiredWorkerLeases({ workId: 't1' }).expired).toBe(0);
    });
});

describe('租约变更回调（u84：宿主据此往项目房广播 lease.changed）', () => {
    it('acquire / write / release / 过期懒判 / revoke 触发 onLeaseChange；heartbeat 不触发', () => {
        const changes: string[] = [];
        const store = openTestStore(':memory:', { onLeaseChange: (workId) => changes.push(workId) });
        store.saveTask({
            id: 't1',
            title: '任务一',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        seedBot(store, { id: 'owner-bot', type: 'project', domainId: 't1' });
        store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();
        const workitem = store.saveWorkItem({ taskId: 't1', workitem: '子任务', status: 'open' });

        const first = store.acquireWorkerLease({ workId: 't1' });
        expect(changes).toEqual(['t1']);

        // 心跳只是续期，不是状态变化 → 不广播（否则每 5 分钟的报告都白拉一次）
        store.heartbeatWorkerLease({ leaseId: first.id, token: first.fencingToken });
        expect(changes).toEqual(['t1']);

        store.writeWorkerOutput({
            workId: 't1',
            workitemId: workitem.id,
            workerBotId: first.workerBotId,
            fencingToken: first.fencingToken,
            deliverable: 'd',
            receipt: 'r',
        });
        expect(changes).toEqual(['t1', 't1']);

        store.releaseWorkerLease({ leaseId: first.id });
        expect(changes).toEqual(['t1', 't1', 't1']);

        // 过期是读时懒判：list 把 active 判成 expired 时也要报一次
        const second = store.acquireWorkerLease({ workId: 't1' });
        store.db.prepare('UPDATE work_worker_leases SET expires_at = 1 WHERE id = ?').run(second.id);
        const beforeExpire = changes.length;
        store.listWorkerLeases({ workId: 't1' });
        expect(changes.length).toBe(beforeExpire + 1);
        expect(changes.at(-1)).toBe('t1');

        const third = store.acquireWorkerLease({ workId: 't1' });
        const beforeRevoke = changes.length;
        store.revokeWorkerLease({ leaseId: third.id });
        expect(changes.length).toBe(beforeRevoke + 1);
        expect(changes.every((id) => id === 't1')).toBe(true);
    });
});

describe('迁移 148-worker-leases + 152-lease-work-level', () => {
    it('空库有 work_worker_leases（无 workitem_id）+ work_items 三列；唯一 active 按 work_id；幂等', () => {
        const store = openTestStore(':memory:');
        const hasTable = (name: string): boolean =>
            store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
            undefined;
        const columns = (table: string): Set<string> =>
            new Set(
                (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
            );
        expect(hasTable('work_worker_leases')).toBe(true);
        expect(columns('work_worker_leases').has('workitem_id')).toBe(false);
        expect(columns('work_items').has('assignee_bot_id')).toBe(true);
        expect(columns('work_items').has('deliverable')).toBe(true);
        expect(columns('work_items').has('receipt')).toBe(true);

        // 唯一 active 索引：同一 work_id 不能插两条 active（u78：按 Work）
        store.db
            .prepare(
                'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at) ' +
                    "VALUES ('wl-a', 't1', 'p', 'w1', 's1', 1, 'active', 1, 2, 1, 1)",
            )
            .run();
        expect(() =>
            store.db
                .prepare(
                    'INSERT INTO work_worker_leases (id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at) ' +
                        "VALUES ('wl-b', 't1', 'p', 'w2', 's2', 2, 'active', 1, 2, 1, 1)",
                )
                .run(),
        ).toThrow(/UNIQUE/);

        // 幂等：再跑一遍 153 的 up 不报错
        const migration = migrations.find((item) => item.id === 'lease-work-level');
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
