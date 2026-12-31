// worker.test.ts —— Work 执行者（executor，2026-12-30 v3 / Work #305）的存储层契约。
//
// 钉：
//   1. 读模型：executor = worker_bot_id ?? owner_bot_id（不增列 / 不迁移，无「未分配」态）；
//      session 由 worker bot 反查（agent_bots.domain_id）—— 不再存 worker_session_id 列（迁移 165 删列）；
//   2. assign（换执行者）：建 worker bot + Session + 写 Work 执行者列 + executor_changed 事件；token=1；
//      事件只带 from/to botId（不带 fromSessionId/toSessionId）；
//      requestId 幂等；worker 不能派 worker / 不能换执行者；直接再 assign = 换人（token +1，旧 token 写被拒）；
//   3. fencing 写：当前 token 可写任意 WorkItem；错 token / 非持有者 / 换人后的旧 token 被拒；
//   4. resetToOwner（Work 归档）：执行者回 owner，token +1，事件 executor_changed(from→owner, reason)；
//   5. ofSession：当前与历史 session 都能反查 Work 执行者（通过 botOfSession → worker_bot_id / 历史事件 botId）；
//   6. 迁移 162 + 165：旧四张表没了、work_events 在、work_works 有执行者列、无 worker_session_id 列。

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

describe('执行者读模型（v3）：executor = worker_bot_id ?? owner_bot_id', () => {
    it('没派 worker 时 executor = owner（owner 自做，无「未分配」态）；assign 后 = worker', () => {
        const { store } = setup();
        expect(store.executorOfWork('t1')).toMatchObject({
            workId: 't1',
            botId: 'owner-bot',
            kind: 'owner',
            sessionId: null,
            workerBotId: null,
            fencingToken: 0,
            reviewState: 'not_requested',
        });
        const { worker, created } = store.assignWorker({ workId: 't1' });
        expect(created).toBe(true);
        expect(worker.kind).toBe('worker');
        expect(worker.botId).toBe(worker.workerBotId);
        expect(worker.sessionId).not.toBeNull();
        expect(worker.fencingToken).toBe(1);
        expect(store.executorOfWork('t1')).toMatchObject({
            botId: worker.workerBotId,
            kind: 'worker',
            sessionId: worker.sessionId,
            workerBotId: worker.workerBotId,
            fencingToken: 1,
            reviewState: 'not_requested',
        });
    });
});

describe('Work 执行者（assign / 换人 / fencing / resetToOwner）', () => {
    it('assign：建 worker bot + Session + 写 Work 行 + executor_changed 事件；token=1', () => {
        const { store } = setup();
        const { worker, created } = store.assignWorker({ workId: 't1' });
        expect(created).toBe(true);
        expect(worker.workId).toBe('t1');
        expect(worker.ownerBotId).toBe('owner-bot');
        expect(worker.fencingToken).toBe(1);

        const work = store.workOf('t1');
        expect(work).toMatchObject({
            workerBotId: worker.workerBotId,
            fencingToken: 1,
            reviewState: 'not_requested',
        });
        // work_works 不再有 worker_session_id 列（session 已改由 worker bot 反查）
        const workCols = store.db.prepare('PRAGMA table_info(work_works)').all() as Array<{ name: string }>;
        expect(workCols.map((col) => col.name)).not.toContain('worker_session_id');

        const bot = store.db
            .prepare('SELECT type, parent_bot_id, domain_id FROM agent_bots WHERE id = ?')
            .get(worker.workerBotId) as Record<string, unknown>;
        expect(bot).toEqual({ type: 'worker', parent_bot_id: 'owner-bot', domain_id: worker.sessionId });

        // worker 不建 task 账本；worker 会话不进侧栏
        expect(store.workOf(worker.sessionId ?? '')).toBeUndefined();
        expect(store.listWorkItems(worker.sessionId ?? '')).toEqual([]);
        expect(store.listChats().some((chat) => chat.id === worker.sessionId)).toBe(false);

        // 事件：executor_changed（from owner → to worker；attempt = token）—— 只带 botId，不带 session
        const events = store.listWorkEvents('t1');
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ kind: 'executor_changed', attempt: 1, actor: 'owner-bot' });
        expect(events[0]?.data).toMatchObject({
            from: 'owner-bot',
            to: worker.workerBotId,
            fromKind: 'owner',
            toKind: 'worker',
        });
        expect(events[0]?.data?.['toSessionId']).toBeUndefined();
        expect(events[0]?.data?.['fromSessionId']).toBeUndefined();
        expect(typeof events[0]?.data?.['reason']).toBe('string');

        // worker 会话投影（title = Work 标题）
        const chat = store.workerChatOf(worker.sessionId ?? '');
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
        expect(store.listWorkEvents('t1').filter((event) => event.kind === 'executor_changed')).toHaveLength(1);
    });

    it('worker 不能派 worker / 不能换执行者（只有 owner / 人 / Work 归档可触发）', () => {
        const { store } = setup();
        const owner = store.assignWorker({ workId: 't1' });
        expect(() =>
            store.assignWorker({
                workId: 't1',
                parentBotId: owner.worker.workerBotId ?? undefined,
            }),
        ).toThrow(/不能/);
        expect(() =>
            store.assignWorker({
                workId: 't1',
                callerBotId: owner.worker.workerBotId ?? undefined,
            }),
        ).toThrow(/不能派 \/ 换执行者/);
    });

    it('fencing 写：当前 token 可写任意 WorkItem；错 token / 非持有者 / 换人后旧 token 被拒', () => {
        const { store, workitem } = setup();
        const { worker: first } = store.assignWorker({ workId: 't1' });
        const firstBotId = first.workerBotId ?? '';

        const written = store.writeWorkerOutput({
            workId: 't1',
            workitemId: workitem.id,
            workerBotId: firstBotId,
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
                workerBotId: firstBotId,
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

        // 直接换人 → token 2（不需要先 release / revoke）；旧 token 写被拒
        const { worker: second } = store.assignWorker({ workId: 't1', reason: '换一个' });
        expect(second.fencingToken).toBe(2);
        expect(second.workerBotId).not.toBe(firstBotId);
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: firstBotId,
                fencingToken: 1,
                deliverable: 'x',
            }),
        ).toThrow(/持有者|token/);
        expect(() =>
            store.writeWorkerOutput({
                workId: 't1',
                workitemId: workitem.id,
                workerBotId: second.workerBotId ?? '',
                fencingToken: 1,
                deliverable: 'x',
            }),
        ).toThrow(/token/);

        // 事件：只写 executor_changed（from 第一个 worker → to 第二个 worker）
        const events = store.listWorkEvents('t1');
        expect(events.map((event) => event.kind)).toEqual(['executor_changed', 'executor_changed']);
        expect(events[1]?.data).toMatchObject({
            from: firstBotId,
            to: second.workerBotId,
            fromKind: 'worker',
            toKind: 'worker',
            reason: '换一个',
        });
        expect(events[1]?.data?.['toSessionId']).toBeUndefined();
        expect(events[1]?.data?.['fromSessionId']).toBeUndefined();
    });

    it('resetToOwner（Work 归档触发）：执行者回 owner，token +1，executor_changed(reason=Work 归档)', () => {
        const { store } = setup();
        const { worker } = store.assignWorker({ workId: 't1' });
        const next = store.resetExecutorToOwner({ workId: 't1', reason: 'Work 归档' });
        expect(next).toMatchObject({
            botId: 'owner-bot',
            kind: 'owner',
            sessionId: null,
            workerBotId: null,
            ownerBotId: 'owner-bot',
            fencingToken: 2,
        });
        expect(store.workOf('t1')).toMatchObject({ workerBotId: null, fencingToken: 2 });
        const last = store.listWorkEvents('t1').at(-1);
        expect(last).toMatchObject({ kind: 'executor_changed', attempt: 2 });
        expect(last?.data).toMatchObject({
            from: worker.workerBotId,
            to: 'owner-bot',
            fromKind: 'worker',
            toKind: 'owner',
            reason: 'Work 归档',
        });
        // 已回 owner 再 reset 是幂等 no-op（不加事件 / 不加 token）
        const again = store.resetExecutorToOwner({ workId: 't1' });
        expect(again.fencingToken).toBe(2);
        expect(store.listWorkEvents('t1')).toHaveLength(2);
    });

    it('ofSession：当前与历史 session 都能反查 Work 执行者', () => {
        const { store } = setup();
        const { worker: first } = store.assignWorker({ workId: 't1' });
        const { worker: second } = store.assignWorker({ workId: 't1' });

        expect(store.workerBySession(second.sessionId ?? '')).toMatchObject({
            workId: 't1',
            workerBotId: second.workerBotId,
            sessionId: second.sessionId,
            kind: 'worker',
        });
        const historical = store.workerBySession(first.sessionId ?? '');
        expect(historical).toMatchObject({ workId: 't1', workerBotId: first.workerBotId, fencingToken: 1 });
        expect(historical?.sessionId).toBe(first.sessionId);
    });

    it('session 由 worker bot 反查（agent_bots.domain_id）：改 domain_id 就读新 session；owner 自做无独立会话', () => {
        const { store } = setup();
        const { worker } = store.assignWorker({ workId: 't1' });
        const botId = worker.workerBotId ?? '';
        expect(store.executorOfWork('t1')?.sessionId).toBe(worker.sessionId);
        store.db.prepare('UPDATE agent_bots SET domain_id = ? WHERE id = ?').run('sess-new', botId);
        expect(store.sessionOfBot(botId)).toBe('sess-new');
        expect(store.executorOfWork('t1')?.sessionId).toBe('sess-new');
        expect(store.workerBySession('sess-new')?.workerBotId).toBe(botId);
        // 老 session（已不在 domain_id 上）仍能靠历史事件反查（bot 还在 => botOfSession 查不到，走事件 sessionId 兼容）
        expect(store.workerBySession(worker.sessionId ?? '')).toBeUndefined();
    });

    it('list：派生读模型列出所有 Work 的执行者（owner 自做 + worker 都在）', () => {
        const { store } = setup();
        store.saveWork({
            id: 't2',
            title: '任务二',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            ownerBotId: 'owner-bot',
        });
        store.assignWorker({ workId: 't1' });
        const all = store.listWorkers();
        expect(all.map((executor) => executor.workId).sort()).toEqual(['t1', 't2']);
        expect(all.find((executor) => executor.workId === 't2')).toMatchObject({
            botId: 'owner-bot',
            kind: 'owner',
            sessionId: null,
        });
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
