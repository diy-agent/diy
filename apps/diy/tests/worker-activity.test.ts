// worker-activity.test.ts —— 按 Work 投影 worker 会话活动（u85）的单元测试。
//
// 判据：
//   · 每个 Work 只认**最新**那张租约（fencing token 每 Work 单调 +1；同 token 退 createdAt）；
//   · running / queued / pendingAsks / unread / broken 全部按最新 worker 会话算；
//   · broken 用 needsAttentionOutcome（interrupted 不算错，与侧栏红图标同一口径）；
//   · 没有任何租约 → 直接空表，不白查三次库。

import { describe, expect, it } from 'vitest';

import {
    latestLeaseByWork,
    workerActivityByWork,
    type WorkerActivityDeps,
    type WorkerLeaseLite,
} from '../server/worker-activity';

function lease(over: Partial<WorkerLeaseLite> & { workId: string; sessionId: string; workerBotId: string }): WorkerLeaseLite {
    return { status: 'active', fencingToken: 1, createdAt: 1, ...over };
}

function depsOf(over: Partial<WorkerActivityDeps> = {}): WorkerActivityDeps {
    return {
        isRunning: async () => false,
        queuedByChat: async () => ({}),
        pendingAsksByChat: async () => ({}),
        unreadByChat: async () => ({}),
        outcomeOf: async () => undefined,
        ...over,
    };
}

describe('latestLeaseByWork：每 Work 只取最新租约', () => {
    it('fencing token 大的胜出；同 token 取 createdAt 更新的', () => {
        const latest = latestLeaseByWork([
            lease({ workId: 'w1', sessionId: 's-old', workerBotId: 'b-old', status: 'released', fencingToken: 1, createdAt: 100 }),
            lease({ workId: 'w1', sessionId: 's-new', workerBotId: 'b-new', fencingToken: 2, createdAt: 200 }),
            lease({ workId: 'w2', sessionId: 's-2a', workerBotId: 'b-2a', fencingToken: 1, createdAt: 100 }),
            lease({ workId: 'w2', sessionId: 's-2b', workerBotId: 'b-2b', fencingToken: 1, createdAt: 300 }),
        ]);
        expect(latest.get('w1')?.sessionId).toBe('s-new');
        expect(latest.get('w2')?.sessionId).toBe('s-2b');
    });
});

describe('workerActivityByWork：按 Work 投影 worker 会话活动', () => {
    it('running / queued / pendingAsks / unread / broken 各归各的会话', async () => {
        const calls: Array<[string, string]> = [];
        const activity = await workerActivityByWork(
            [
                lease({ workId: 'w-run', sessionId: 's-run', workerBotId: 'b-run' }),
                lease({ workId: 'w-ask', sessionId: 's-ask', workerBotId: 'b-ask', status: 'released' }),
                lease({ workId: 'w-err', sessionId: 's-err', workerBotId: 'b-err', status: 'released' }),
            ],
            depsOf({
                isRunning: async (chatId, botId) => {
                    calls.push([chatId, botId]);
                    return chatId === 's-run' && botId === 'b-run';
                },
                queuedByChat: async () => ({ 's-run': 2, 's-ask': 1 }),
                pendingAsksByChat: async () => ({ 's-ask': ['问题一', '问题二'] }),
                unreadByChat: async () => ({ 's-run': 3 }),
                outcomeOf: async (chatId) => (chatId === 's-err' ? 'failed' : 'done'),
            }),
        );
        expect(activity['w-run']).toEqual({ running: true, queued: 2, pendingAsks: 0, unread: 3, broken: false });
        expect(activity['w-ask']).toEqual({ running: false, queued: 1, pendingAsks: 2, unread: 0, broken: false });
        expect(activity['w-err']).toEqual({ running: false, queued: 0, pendingAsks: 0, unread: 0, broken: true });
        expect(calls).toContainEqual(['s-run', 'b-run']);
    });

    it('只算最新租约的会话（老 worker 会话的 running 不挂在 Work 上）', async () => {
        const seen: string[] = [];
        const activity = await workerActivityByWork(
            [
                lease({ workId: 'w1', sessionId: 's-old', workerBotId: 'b-old', status: 'revoked', fencingToken: 1, createdAt: 100 }),
                lease({ workId: 'w1', sessionId: 's-new', workerBotId: 'b-new', fencingToken: 2, createdAt: 200 }),
            ],
            depsOf({
                isRunning: async (chatId) => {
                    seen.push(chatId);
                    return chatId === 's-old';
                },
            }),
        );
        expect(seen).toEqual(['s-new']);
        expect(activity['w1']?.running).toBe(false);
    });

    it('broken 用 needsAttentionOutcome 口径：interrupted 不算错', async () => {
        const activity = await workerActivityByWork(
            [lease({ workId: 'w-int', sessionId: 's-int', workerBotId: 'b-int' })],
            depsOf({ outcomeOf: async () => 'interrupted' }),
        );
        expect(activity['w-int']?.broken).toBe(false);
    });

    it('没有任何租约：直接空对象，不查库', async () => {
        let queried = false;
        const out = await workerActivityByWork([], {
            ...depsOf(),
            queuedByChat: async () => {
                queried = true;
                return {};
            },
        });
        expect(out).toEqual({});
        expect(queried).toBe(false);
    });
});
