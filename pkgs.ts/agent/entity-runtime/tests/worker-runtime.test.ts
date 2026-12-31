// worker-runtime.test.ts —— Work 执行者（worker）会话的运行时行为（2026-12-30 执行者建模 v3 / Work #305）。
//
// 生命周期状态机 / 心跳 / TTL / 自动续期已删（定稿 ②⑤）：
//   · worker 会话照常跑（恢复 / 投递 / 工具面），但不再写任何租约续期状态；
//   · 谁在执行看 executor 派生读模型（executor = worker_bot_id ?? owner_bot_id），
//     在不在跑看会话 activity（running/queued），交付看 WorkItem / review_state。

import { describe, expect, it } from 'vitest';

import { openTestStore, seedBot, TEST_PROJECT_ID } from './test-store';
import { makeChat, waitFor } from './support/harness';

function workerFixture() {
    const store = openTestStore(':memory:');
    store.saveWork({
        id: 't1',
        title: '任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
    });
    seedBot(store, { id: 'owner-bot', type: 'project', domainId: TEST_PROJECT_ID });
    store.db.prepare("UPDATE work_works SET owner_bot_id = 'owner-bot' WHERE id = 't1'").run();
    const workitem = store.saveWorkItem({ workId: 't1', workitem: '做点事', status: 'open' });
    const { worker } = store.assignWorker({ workId: 't1' });
    const spec = store.workerChatOf(worker.sessionId ?? '');
    if (spec === undefined) throw new Error('workerChatOf 没给出 worker 会话投影');
    return { store, worker, spec, workitem };
}

describe('worker 会话运行时（v3：无心跳 / TTL / 续期状态机）', () => {
    it('重启恢复：pending 投递照常重投（不依赖租约续期；executor 读模型不变）', async () => {
        const { store, worker, spec } = workerFixture();
        const sessionId = worker.sessionId ?? '';
        const workerBotId = worker.workerBotId ?? '';
        // 进程死前留下的 pending 投递（旧库里的 worker_expires_at 残留值不影响读模型）
        store.db.prepare("UPDATE work_works SET worker_expires_at = 1, worker_status = 'active' WHERE id = 't1'").run();
        store.setDelivery({
            chatId: sessionId,
            messageId: 'm-recover',
            botId: workerBotId,
            state: 'pending',
            text: '继续干活',
        });

        const h = await makeChat({ spec, store });
        await h.chat.recover();

        // 恢复后投递被正常送达；执行者读模型仍是这个 worker（没有 heartbeat/TTL 写回）
        await waitFor(
            () =>
                store
                    .listDeliveries(sessionId)
                    .find((item) => item.messageId === 'm-recover')?.state === 'delivered',
        );
        const delivery = store.listDeliveries(sessionId).find((item) => item.messageId === 'm-recover');
        expect(delivery?.state).toBe('delivered');
        expect(h.runs.length).toBeGreaterThan(0);
        expect(store.executorOfWork('t1')).toMatchObject({
            workId: 't1',
            botId: workerBotId,
            kind: 'worker',
            sessionId,
            fencingToken: worker.fencingToken,
        });
    });

    it('worker 会话活动不写执行者生命周期列（老列留原值，读模型只看派生）', async () => {
        const { store, worker, spec } = workerFixture();
        store.db
            .prepare("UPDATE work_works SET worker_status = 'released', worker_heartbeat_at = 123, worker_expires_at = 456 WHERE id = 't1'")
            .run();
        const h = await makeChat({ spec, store });
        await h.chat.say({ text: '开始干活', author: { id: 'human:1', name: '我', role: 'human' } });
        await waitFor(() => h.runs.length > 0);
        // 老 lifecycle 列没被续期器改写；executor 读模型仍是当前 worker
        const row = store.db
            .prepare('SELECT worker_status, worker_heartbeat_at, worker_expires_at FROM work_works WHERE id = ?')
            .get('t1') as Record<string, unknown>;
        expect(row).toEqual({ worker_status: 'released', worker_heartbeat_at: 123, worker_expires_at: 456 });
        expect(store.executorOfWork('t1')).toMatchObject({
            botId: worker.workerBotId,
            kind: 'worker',
            sessionId: worker.sessionId,
        });
    });
});
