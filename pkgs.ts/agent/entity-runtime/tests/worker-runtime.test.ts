// worker-runtime.test.ts —— Work 执行者（worker）的宿主自动续期（#259 u1）与恢复续期（#259 u2）；Work #281 模型。
//
// 判据（用户口径）：
//   · u1：只要 worker 会话还在跑（turn.start / step / 工具 / chat 等事件），宿主自动续租；
//         进程活着且在干活，租约就一定 active；过期只表示宿主真不在了。
//   · u2：重启恢复时，恢复清单里带 interrupted / working 投递的 worker 会话 → 恢复直接续租
//         （expired 也能续回 active），不是等过期。

import { describe, expect, it } from 'vitest';

import { openTestStore, seedBot, TEST_PROJECT_ID } from './test-store';
import { HUMAN, makeChat, waitFor } from './support/harness';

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
    const spec = store.workerChatOf(worker.sessionId);
    if (spec === undefined) throw new Error('workerChatOf 没给出 worker 会话投影');
    return { store, worker, spec, workitem };
}

describe('worker 宿主自动续期 / 恢复续期（#259）', () => {
    it('u1：worker 会话一有活动（turn.start 等）宿主自动续租 —— 过期前也不再靠模型手动 heartbeat', async () => {
        const { store, worker, spec } = workerFixture();
        // 把执行者推到过期（模拟长时间在跑 / 上次宿主不在）：事件到来后应被续回 active
        store.db.prepare("UPDATE work_works SET worker_expires_at = 1 WHERE id = 't1'").run();

        const h = await makeChat({ spec, store });
        await h.chat.say({ text: '开始干活', author: HUMAN });

        await waitFor(() => {
            const fresh = store.workerOfWork('t1');
            return fresh?.status === 'active' && fresh.expiresAt > Date.now() + 5 * 60_000;
        });
        const fresh = store.workerOfWork('t1');
        expect(fresh?.status).toBe('active');
        expect(fresh?.fencingToken).toBe(worker.fencingToken);
        expect(fresh?.endedAt).toBeNull();
        // 续期不动 fencing token（模型手里的旧 token 仍然有效）
        expect(fresh?.workerBotId).toBe(worker.workerBotId);
    });

    it('u2：重启恢复（recover）时先续租再重投 —— expired 租约续回 active，工作接着跑', async () => {
        const { store, worker, spec } = workerFixture();
        // 进程死前留下的 pending 投递 + 已过期的执行者
        store.setDelivery({
            chatId: worker.sessionId,
            messageId: 'm-recover',
            botId: worker.workerBotId,
            state: 'pending',
            text: '继续干活',
        });
        store.db.prepare("UPDATE work_works SET worker_expires_at = 1 WHERE id = 't1'").run();
        expect(store.workerOfWork('t1')?.status).toBe('expired');

        const h = await makeChat({ spec, store });
        await h.chat.recover();

        const fresh = store.workerOfWork('t1');
        expect(fresh?.status).toBe('active');
        expect(fresh?.endedAt).toBeNull();
        expect(fresh?.expiresAt).toBeGreaterThan(Date.now() + 5 * 60_000);
        // 恢复续租后，那条 pending 投递被正常重投并送达
        await waitFor(
            () =>
                store
                    .listDeliveries(worker.sessionId)
                    .find((item) => item.messageId === 'm-recover')?.state === 'delivered',
        );
        const delivery = store.listDeliveries(worker.sessionId).find((item) => item.messageId === 'm-recover');
        expect(delivery?.state).toBe('delivered');
        expect(h.runs.length).toBeGreaterThan(0);
    });
});
