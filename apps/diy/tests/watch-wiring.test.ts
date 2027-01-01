// watch-wiring.test.ts —— 观测巡检装配：起 Watcher / 注册包规则 / 接 alerts（Work #338 u5；#346 降温）。
//
// 判据：
//   · finding（agent 面 / work 面）→ 只入账 alerts 账本（页面 / OS 提醒）+ metrics，
//     **不往房间发消息、不唤醒任何 bot**（2027-01-01 用户裁：watch 太强，引发消息风暴 + 唤醒 @world）；
//   · 同 Work 既停滞又有 done 待验收 → 只出一条 alert（awaiting-accept，带 blocker 文案）；
//   · 「等 ask / 排队」的会话不算 running（防 stuckSession 误报，u2 review 小注）；
//   · finding 消失后 onResolved 把对应 alert 摘掉。

import { describe, expect, it } from 'vitest';

import { AlertLedger } from '@diy-agent/attention';
import { defaultFlowCatalog } from '@diy-agent/protocol';

import { mountWatchWiring, type WatchWiringDeps } from '../server/watch-wiring';

const NOW = 10_000_000;

function fakeWiring(over: Partial<WatchWiringDeps> = {}) {
    const ledger = new AlertLedger({ now: () => NOW });
    let broadcasts = 0;
    const wakes: Array<{ gapMs: number; at: number }> = [];
    const store: WatchWiringDeps['store'] = {
        listChats: async () => [{ id: 'chat-1', botId: 'b1', data: { title: '房间一' } }],
        listWorks: async () => [
            {
                id: 'task:t-1',
                number: 220,
                title: '任务一',
                flowId: 'dev',
                flowCurrent: null,
                approvalMode: null,
                status: 'open',
                closedAt: null,
                reviewState: 'not_requested',
                updatedAt: NOW - 1000,
            },
        ],
        listWorkItems: async () => [
            { id: 'u1', number: 1, workitem: 'WorkItem u1', status: 'done' as const, updatedAt: NOW - 1000 },
        ],
        lastItemAtByChat: async () => ({ 'chat-1': NOW - 1000 }),
        pendingAsksByChat: async () => ({}),
        queuedByChat: async () => ({}),
        sessionOfBot: async () => null,
        reads: { pendingAsks: async () => [] },
    };
    const deps: WatchWiringDeps = {
        store,
        context: () => ({ catalog: defaultFlowCatalog(), approvalMode: 'auto' }),
        alertLedger: () => ledger,
        broadcastActivity: () => {
            broadcasts += 1;
        },
        onWake: (gapMs, at) => void wakes.push({ gapMs, at }),
        runningOf: async () => false,
        activityAtOf: () => undefined,
        turnOf: async () => ({ outcome: 'failed', at: NOW - 1000, message: 'boom' }),
        executorActivityOf: async () => ({ running: false, queued: 0, broken: false }),
        workRoomIdOf: async () => 'room-work',
        workRoomRunningOf: () => false,
        now: () => NOW,
        ...over,
    };
    return { wiring: mountWatchWiring(deps), ledger, broadcasts: () => broadcasts, wakes, deps };
}

describe('mountWatchWiring', () => {
    it('finding → 只入账 alerts（不往房间发消息）；消解 → 摘账', async () => {
        const h = fakeWiring();
        const result = await h.wiring.scanOnce();
        expect(result.agent.findings.map((f) => f.kind)).toContain('turn-failed');
        expect(result.work.findings.map((f) => f.kind)).toContain('awaiting-accept');

        const alerts = h.ledger.list();
        const ids = alerts.map((alert) => alert.id);
        expect(ids).toContain('watch:chat-1:turn-failed:9999000');
        expect(ids).toContain('watch:task:t-1:awaiting-accept');
        // work 面 alert 正文是纯文本（#346 后不再往房间 say markdown / 不唤醒 bot）
        const workAlert = alerts.find((alert) => alert.id === 'watch:task:t-1:awaiting-accept');
        expect(workAlert?.body).toContain('Work #220 任务一 · 待人验收');
        expect(workAlert?.body).toContain('1 条 WorkItem 待验收');
        expect(workAlert?.chatId).toBe('room-work');
        expect(h.broadcasts()).toBeGreaterThan(0);

        // 消解：finding 消失 → 对应 alert 被摘掉
        const clean = fakeWiring({
            turnOf: async () => undefined,
            store: { ...h.deps.store, listWorkItems: async () => [] },
        });
        await clean.wiring.scanOnce(); // 首轮：无 finding
        expect(clean.ledger.list()).toEqual([]);
        h.ledger.remove((alert) => alert.id === 'watch:chat-1:turn-failed:9999000');
    });

    it('同 Work 既停滞又有 done 待验收 → 只出一条 alert（不再「停滞 + 待人验收」两条）', async () => {
        const staleAt = NOW - 2 * 30 * 60_000;
        const h = fakeWiring({
            store: {
                listChats: async () => [{ id: 'chat-1', botId: 'b1', data: { title: '房间一' } }],
                listWorks: async () => [
                    {
                        id: 'task:t-1',
                        number: 220,
                        title: '任务一',
                        flowId: 'dev',
                        flowCurrent: null,
                        approvalMode: null,
                        status: 'open',
                        closedAt: null,
                        reviewState: 'not_requested',
                        updatedAt: staleAt,
                    },
                ],
                listWorkItems: async () => [
                    { id: 'u1', number: 3, workitem: '要收的活\n详细说明', status: 'done' as const, updatedAt: staleAt },
                ],
                lastItemAtByChat: async () => ({ 'task:t-1': staleAt }),
                pendingAsksByChat: async () => ({ 'task:t-1': ['a1'] }),
                queuedByChat: async () => ({}),
                sessionOfBot: async () => null,
                reads: { pendingAsks: async () => [] },
            },
            turnOf: async () => undefined,
        });
        const result = await h.wiring.scanOnce();
        expect(result.work.findings.map((f) => f.kind)).toEqual(['awaiting-accept']);
        // 账本只有一条 work alert（没有重复的 work-stalled）
        const workAlerts = h.ledger.list().filter((alert) => alert.id.includes('task:t-1'));
        expect(workAlerts).toHaveLength(1);
        const body = workAlerts[0]?.body ?? '';
        // 合并后仍带停滞时长 + 待验收情况 + 待答提问 + 可收
        expect(body).toContain('Work #220 任务一 · 待人验收 · 停滞 60 分钟');
        expect(body).toContain('1 条 WorkItem 待验收');
        expect(body).toContain('另有 1 个提问等人回答');
        expect(body).toContain('auto 挡可收');
    });

    it('停滞（无 done）也是纯文本 alert（带序号 + 停滞时长 + 建议）', async () => {
        const staleAt = NOW - 45 * 60_000;
        const h = fakeWiring({
            store: {
                listChats: async () => [{ id: 'chat-1', botId: 'b1', data: { title: '房间一' } }],
                listWorks: async () => [
                    {
                        id: 'task:t-1',
                        number: 220,
                        title: '任务一',
                        flowId: 'dev',
                        flowCurrent: 'dev',
                        approvalMode: null,
                        status: 'open',
                        closedAt: null,
                        reviewState: 'not_requested',
                        updatedAt: staleAt,
                    },
                ],
                listWorkItems: async () => [
                    { id: 'u1', number: 1, workitem: '还在做', status: 'open' as const, updatedAt: staleAt },
                ],
                lastItemAtByChat: async () => ({ 'task:t-1': staleAt }),
                pendingAsksByChat: async () => ({}),
                queuedByChat: async () => ({}),
                sessionOfBot: async () => null,
                reads: { pendingAsks: async () => [] },
            },
            turnOf: async () => undefined,
        });
        await h.wiring.scanOnce();
        const staleAlert = h.ledger.list().find((alert) => alert.id === 'watch:task:t-1:work-stalled');
        expect(staleAlert?.body).toContain('Work #220 任务一 · 停滞 45 分钟');
        expect(staleAlert?.body).toContain('建议：');
    });

    it('等 ask / 排队的会话不算 running（runningOf=true 也不报 session-stuck）', async () => {
        let queued = 1;
        const h = fakeWiring({
            runningOf: async () => true,
            activityAtOf: () => NOW - 10_000_000, // 远超 stuckAfterMs
            store: {
                listChats: async () => [{ id: 'chat-1', botId: 'b1', data: { title: '房间一' } }],
                listWorks: async () => [],
                listWorkItems: async () => [],
                lastItemAtByChat: async () => ({}),
                pendingAsksByChat: async () => ({}),
                queuedByChat: async () => ({ ...(queued > 0 ? { 'chat-1': queued } : {}) }),
                sessionOfBot: async () => null,
                reads: { pendingAsks: async () => [] },
            },
            turnOf: async () => undefined,
        });
        const first = await h.wiring.scanOnce();
        expect(first.agent.findings.map((f) => f.kind)).not.toContain('session-stuck');

        // 不排队了（仍在跑且久无活动）→ 这时才报 session-stuck
        queued = 0;
        const h2 = fakeWiring({
            runningOf: async () => true,
            activityAtOf: () => NOW - 10_000_000,
            store: {
                listChats: async () => [{ id: 'chat-1', botId: 'b1', data: { title: '房间一' } }],
                listWorks: async () => [],
                listWorkItems: async () => [],
                lastItemAtByChat: async () => ({}),
                pendingAsksByChat: async () => ({}),
                queuedByChat: async () => ({}),
                sessionOfBot: async () => null,
                reads: { pendingAsks: async () => [] },
            },
            turnOf: async () => undefined,
        });
        const second = await h2.wiring.scanOnce();
        expect(second.agent.findings.map((f) => f.kind)).toContain('session-stuck');
    });
});
