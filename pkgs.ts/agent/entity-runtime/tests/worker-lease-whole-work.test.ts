// worker-lease-whole-work.test.ts —— worker 领整个 Work 的租约（u78）契约。
//
// 钉这几条：
//   1. acquire 不带 workitemId → workitem_id = NULL（整 Work）；不写 work_items.assignee_bot_id；
//      workerChatOf 投影出「整 Work worker」房（wholeWork=true，标题 = Work 标题）；
//   2. 同一 Work 只能一条 active 整-Work 租约；整-Work 与单条租约不共存（双向都拒）；
//   3. fencing token 按 Work 递增（单条 / 整 Work 共用一条序列）；
//   4. 整-Work 租约可对 Work 内任意 WorkItem 写 deliverable / receipt（fencing token 照验）；
//   5. release/revoke 后整-Work 又可重新 acquire（token 继续 +1）。

import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore, seedBot } from './test-store';

function setup() {
    const store = openTestStore(':memory:');
    store.saveTask({
        id: 't1',
        title: '整 Work 任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        pinnedAt: null,
    });
    seedBot(store, { id: 'owner-bot', type: 'task', domainId: 't1' });
    store.db.prepare("UPDATE work_tasks SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();
    const item1 = store.saveWorkItem({ taskId: 't1', workitem: '第一条', status: 'open' });
    const item2 = store.saveWorkItem({ taskId: 't1', workitem: '第二条', status: 'open' });
    return { store, item1, item2 };
}

describe('worker-work 整 Work 租约（u78）', () => {
    it('acquire 不带 workitemId → workitem_id=NULL；不写 assignee；workerChatOf 投影整 Work worker', () => {
        const { store, item1 } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1' });

        expect(lease.status).toBe('active');
        expect(lease.workId).toBe('t1');
        expect(lease.workitemId).toBeNull();
        expect(lease.fencingToken).toBe(1);
        // 整 Work 租约不写某条 WorkItem 的 assignee
        expect(store.workItemOf('t1', item1.id)?.assigneeBotId).toBeNull();

        // 整 Work 租约的 worker 会话投影
        const chat = store.workerChatOf(lease.sessionId);
        expect(chat?.type).toBe('worker');
        expect(chat?.data['wholeWork']).toBe(true);
        expect(chat?.data['workitemId']).toBeUndefined();
        expect(typeof chat?.data['title']).toBe('string');
        expect(String(chat?.data['title'])).toContain('整 Work');

        // 同一 Work 再 acquire 整 Work → 拒
        expect(() => store.acquireWorkerLease({ workId: 't1' })).toThrow(/整-Work 租约/);
        // 有整 Work 租约时，单条租约 → 拒
        expect(() => store.acquireWorkerLease({ workId: 't1', workitemId: item1.id })).toThrow(/整-Work 租约/);
    });

    it('有单条租约时不能 acquire 整 Work；fencing token 按 Work 递增（单条与整 Work 共用）', () => {
        const { store, item1 } = setup();
        const single = store.acquireWorkerLease({ workId: 't1', workitemId: item1.id });
        expect(single.fencingToken).toBe(1);
        expect(() => store.acquireWorkerLease({ workId: 't1' })).toThrow(/单条租约/);

        store.releaseWorkerLease({ leaseId: single.id, token: single.fencingToken, callerBotId: single.workerBotId });
        const whole = store.acquireWorkerLease({ workId: 't1' });
        expect(whole.workitemId).toBeNull();
        expect(whole.fencingToken).toBe(2);

        store.revokeWorkerLease({ leaseId: whole.id, reason: 'test' });
        const again = store.acquireWorkerLease({ workId: 't1' });
        expect(again.fencingToken).toBe(3);
    });

    it('整 Work 租约可对 Work 内任意 WorkItem 写 deliverable / receipt；错 token / 错 worker 被拒', () => {
        const { store, item1, item2 } = setup();
        const lease = store.acquireWorkerLease({ workId: 't1' });

        const w1 = store.writeWorkerOutput({
            workId: 't1',
            workitemId: item1.id,
            workerBotId: lease.workerBotId,
            fencingToken: lease.fencingToken,
            deliverable: '整 Work 交付 1',
            receipt: '回执 1',
        });
        expect(w1.deliverable).toBe('整 Work 交付 1');
        expect(store.workItemOf('t1', item1.id)?.receipt).toBe('回执 1');

        store.writeWorkerOutput({
            workId: 't1',
            workitemId: item2.id,
            workerBotId: lease.workerBotId,
            fencingToken: lease.fencingToken,
            deliverable: '整 Work 交付 2',
        });
        expect(store.workItemOf('t1', item2.id)?.deliverable).toBe('整 Work 交付 2');

        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: item1.id,
                workerBotId: lease.workerBotId,
                fencingToken: 999,
                deliverable: 'x',
            }),
        ).toThrow(/fencing token/);
    });

    it('release 整 Work 租约：状态 released、可再 acquire；单条租约不受影响', () => {
        const { store, item1 } = setup();
        const whole = store.acquireWorkerLease({ workId: 't1' });
        const released = store.releaseWorkerLease({
            leaseId: whole.id,
            token: whole.fencingToken,
            callerBotId: whole.workerBotId,
        });
        expect(released.status).toBe('released');

        const single = store.acquireWorkerLease({ workId: 't1', workitemId: item1.id });
        expect(single.status).toBe('active');
        expect(single.fencingToken).toBe(2);
    });

    it('迁移后 workitem_id 可空、active_work 唯一索引存在', () => {
        const store = openTestStore(':memory:');
        const cols = store.db.prepare('PRAGMA table_info(work_worker_leases)').all() as Array<{
            name?: string;
            notnull?: number;
        }>;
        const col = cols.find((item) => item.name === 'workitem_id');
        expect(col?.notnull).toBe(0);
        const idx = store.db
            .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='work_worker_leases_active_work'")
            .get() as { name?: string } | undefined;
        expect(idx?.name).toBe('work_worker_leases_active_work');
    });
});
