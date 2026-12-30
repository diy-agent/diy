// worker.test.ts —— Work 执行者（worker）的存储层契约（Work #281：1:1，落 work_works 行 + work_events）。
//
// 钉：
//   1. assign：建 worker bot + Session + 写 Work 执行者列 + worker_assigned 事件；token=1；
//      同 Work 第二次 assign 被拒；requestId 幂等；worker 不能派 worker；
//   2. heartbeat：有效 token 续期；错 token 被拒；过期懒判 + expired 可续回 active；
//   3. fencing 写：旧 token / 非持有者被拒；当前 token 可写任意 WorkItem；
//   4. release / revoke：状态正确（事件留痕）；worker 不能 revoke；revoke 后可重派（token 递增）；
//   5. worker 会话投影（workerChatOf）与 ofSession（含历史 session）；
//   6. 迁移 162：旧四张表没了、work_events 在、work_works 有执行者列。

import { describe, expect, it } from 'vitest';

import { migrations } from '@diy-agent/migration';

import { TEST_PROJECT_ID, openTestStore, seedBot } from './test-store';

function setup() {
    const store = openTestStore(':memory:');
    store.saveWork({
        id: 't1',
        title: '任务一',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
    });
    seedBot(store, { id: 'owner-bot', type: 'project', domainId: 't1' });
    store.db.prepare("UPDATE work_works SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();
    const workitem = store.saveWorkItem({ workId: 't1', workitem: '实现 worker', status: 'open' });
    return { store, workitem };
}

function expire(store: ReturnType<typeof openTestStore>, workId: string): void {
    store.db.prepare('UPDATE work_works SET worker_expires_at = 1 WHERE id = ?').run(workId);
}

describe('Work 执行者（assign / heartbeat / 过期 / fencing / release / revoke）', () => {
    it('assign：建 worker bot + Session + 写 Work 行 + worker_assigned 事件；token=1', () => {
        const { store } = setup();
        const { worker, created } = store.assignWorker({ workId: 't1' });
        expect(created).toBe(true);
        expect(worker.status).toBe('active');
        expect(worker.workId).toBe('t1');
        expect(worker.parentBotId).toBe('owner-bot');
        expect(worker.fencingToken).toBe(1);
        expect(worker.expiresAt).toBeGreaterThan(worker.heartbeatAt);

        const work = store.workOf('t1');
        expect(work).toMatchObject({
            workerBotId: worker.workerBotId,
            workerSessionId: worker.sessionId,
            fencingToken: 1,
            workerStatus: 'active',
            reviewState: 'not_requested',
        });

        const bot = store.db
            .prepare('SELECT type, parent_bot_id, domain_id FROM agent_bots WHERE id = ?')
            .get(worker.workerBotId) as Record<string, unknown>;
        expect(bot).toEqual({ type: 'worker', parent_bot_id: 'owner-bot', domain_id: worker.sessionId });

        // worker 不建 task 账本；worker 会话不进侧栏
        expect(store.workOf(worker.sessionId)).toBeUndefined();
        expect(store.listWorkItems(worker.sessionId)).toEqual([]);
        expect(store.listChats().some((chat) => chat.id === worker.sessionId)).toBe(false);

        // 同 Work 第二次 assign 被拒（1:1）
        expect(() => store.assignWorker({ workId: 't1' })).toThrow(/已有 active/);

        // 事件：worker_assigned（attempt = token）
        const events = store.listWorkEvents('t1');
        expect(events.filter((event) => event.kind === 'worker_assigned')).toHaveLength(1);
        expect(events[0]).toMatchObject({ kind: 'worker_assigned', attempt: 1, actor: 'owner-bot' });

        // worker 会话投影（title = Work 标题）
        const chat = store.workerChatOf(worker.sessionId);
        expect(chat?.type).toBe('worker');
        expect(chat?.data['workId']).toBe('t1');
        expect(chat?.data['title']).toBe('任务一');
    });

    it('requestId 幂等：同 requestId 再 assign 返回同一个执行者（created=false）', () => {
        const { store } = setup();
        const first = store.assignWorker({ workId: 't1', requestId: 'r1' });
        const second = store.assignWorker({ workId: 't1', requestId: 'r1' });
        expect(first.created).toBe(true);
        expect(second.created).toBe(false);
        expect(second.worker.workerBotId).toBe(first.worker.workerBotId);
        expect(store.listWorkEvents('t1').filter((event) => event.kind === 'worker_assigned')).toHaveLength(1);
    });

    it('worker 不能派 worker（单级）', () => {
        const { store } = setup();
        const owner = store.assignWorker({ workId: 't1' });
        expect(() => store.assignWorker({ workId: 't1', parentBotId: owner.worker.workerBotId })).toThrow(/不能/);
    });

    it('heartbeat：有效 token 续期；错 token 被拒；过期懒判为 expired 后可续回 active', () => {
        const { store } = setup();
        const { worker } = store.assignWorker({ workId: 't1' });

        const renewed = store.heartbeatWorker({
            workId: 't1',
            token: worker.fencingToken,
            callerBotId: worker.workerBotId,
        });
        expect(renewed.status).toBe('active');
        expect(renewed.expiresAt).toBeGreaterThan(worker.expiresAt - 1);

        expect(() => store.heartbeatWorker({ workId: 't1', token: 99 })).toThrow(/token/);

        // 过期懒判 → expired（事件 worker_expired）；heartbeat 可续回 active
        expire(store, 't1');
        expect(store.workerOfWork('t1')?.status).toBe('expired');
        expect(store.listWorkEvents('t1').some((event) => event.kind === 'worker_expired')).toBe(true);
        const revived = store.heartbeatWorker({ workId: 't1', token: 1 });
        expect(revived.status).toBe('active');
        expect(revived.endedAt).toBeNull();
        expect(revived.expiresAt).toBeGreaterThan(Date.now() + 60_000);
    });

    it('fencing 写：当前 token 可写任意 WorkItem；旧 token / 非持有者 / released 后被拒', () => {
        const { store, workitem } = setup();
        const { worker: first } = store.assignWorker({ workId: 't1' });

        const written = store.writeWorkerOutput({
            workId: 't1',
            workitemId: workitem.id,
            workerBotId: first.workerBotId,
            fencingToken: 1,
            deliverable: '交付 A',
            receipt: '回执 A',
        });
        expect(written.deliverable).toBe('交付 A');
        expect(store.workItemOf('t1', workitem.id)).toMatchObject({ deliverable: '交付 A', receipt: '回执 A' });

        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: first.workerBotId,
                fencingToken: 99,
                deliverable: 'x',
            }),
        ).toThrow(/token/);
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: 'other-bot',
                fencingToken: 1,
                deliverable: 'x',
            }),
        ).toThrow(/持有者/);

        store.releaseWorker({ workId: 't1', token: 1 });
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: first.workerBotId,
                fencingToken: 1,
                deliverable: 'x',
            }),
        ).toThrow(/released/);
    });

    it('release / revoke：状态 + 事件；worker 不能 revoke；revoke 后可重派（token=2，旧 token 失效）', () => {
        const { store, workitem } = setup();
        const { worker: first } = store.assignWorker({ workId: 't1' });

        const released = store.releaseWorker({ workId: 't1', token: 1, callerBotId: first.workerBotId });
        expect(released.status).toBe('released');
        expect(released.endedAt).not.toBeNull();
        expect(() => store.heartbeatWorker({ workId: 't1', token: 1 })).toThrow(/released/);

        // 重派 → token 2
        const { worker: second } = store.assignWorker({ workId: 't1' });
        expect(second.fencingToken).toBe(2);
        expect(second.workerBotId).not.toBe(first.workerBotId);
        // 旧 token 写不进
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: first.workerBotId,
                fencingToken: 1,
                deliverable: 'x',
            }),
        ).toThrow(/持有者|token/);

        // worker 不能 revoke
        expect(() => store.revokeWorker({ workId: 't1', callerBotId: second.workerBotId })).toThrow(/不能 revoke/);
        const revoked = store.revokeWorker({ workId: 't1', reason: '重派' });
        expect(revoked.status).toBe('revoked');
        // 第三次 → token 3
        expect(store.assignWorker({ workId: 't1' }).worker.fencingToken).toBe(3);

        const kinds = store.listWorkEvents('t1').map((event) => event.kind);
        expect(kinds).toEqual([
            'worker_assigned',
            'worker_released',
            'worker_assigned',
            'worker_revoked',
            'worker_assigned',
        ]);
    });

    it('ofSession：当前与历史 session 都能反查 Work 执行者（历史会话续期器会自己停）', () => {
        const { store } = setup();
        const { worker: first } = store.assignWorker({ workId: 't1' });
        store.releaseWorker({ workId: 't1' });
        const { worker: second } = store.assignWorker({ workId: 't1' });

        expect(store.workerBySession(second.sessionId)).toMatchObject({
            workId: 't1',
            workerBotId: second.workerBotId,
            status: 'active',
        });
        const historical = store.workerBySession(first.sessionId);
        expect(historical).toMatchObject({ workId: 't1', workerBotId: first.workerBotId, fencingToken: 1 });
        expect(historical?.status).not.toBe('active');
    });
});

describe('迁移 162：Work 模型收敛（旧四表删除 / work_events 建好）', () => {
    it('work_worker_leases / work_delegations / work_delegation_events / work_flow_events 都不在；work_events 在', () => {
        const { store } = setup();
        const tables = store.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
            .all() as Array<{ name: string }>;
        const names = new Set(tables.map((row) => row.name));
        expect(names.has('work_events')).toBe(true);
        expect(names.has('work_worker_leases')).toBe(false);
        expect(names.has('work_delegations')).toBe(false);
        expect(names.has('work_delegation_events')).toBe(false);
        expect(names.has('work_flow_events')).toBe(false);
        // 162 已在迁移清单里
        expect(migrations.some((migration) => migration.id === 'work-model-collapse')).toBe(true);
    });
});
