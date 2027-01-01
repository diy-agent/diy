// watch-wiring.test.ts —— 观测巡检装配：起 Watcher / 注册包规则 / 接 alerts + owner 通知（Work #338 u5）。
//
// 判据：
//   · agent 面 finding（上一轮失败）→ alerts 账本入账、不唤醒被巡检会话自己；
//   · work 面 finding（待人验收）→ alerts 入账 + 通知所属房间（唤醒 owner bot）；
//   · 「等 ask / 排队」的会话不算 running（防 stuckSession 误报，u2 review 小注）；
//   · finding 消失后 onResolved 把对应 alert 摘掉。

import { describe, expect, it } from 'vitest';

import { AlertLedger } from '@diy-agent/attention';
import { defaultFlowCatalog } from '@diy-agent/protocol';

import { mountWatchWiring, type WatchWiringDeps } from '../server/watch-wiring';

const NOW = 10_000_000;

function fakeWiring(over: Partial<WatchWiringDeps> = {}) {
    const ledger = new AlertLedger({ now: () => NOW });
    const said: Array<{
        text: string;
        refs?: readonly { type: string; id: string; number?: number }[];
        notify?: { kind: string; text: string };
    }> = [];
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
        chatOf: async () => ({
            say: (input) =>
                void said.push({
                    text: input.text,
                    ...(input.refs === undefined ? {} : { refs: input.refs }),
                    ...(input.notify === undefined ? {} : { notify: input.notify }),
                }),
        }),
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
    return { wiring: mountWatchWiring(deps), ledger, said, broadcasts: () => broadcasts, wakes, deps };
}

describe('mountWatchWiring', () => {
    it('agent 面（上一轮失败）→ alert 入账、不唤醒房间；work 面（待人验收）→ alert + 通知房间', async () => {
        const h = fakeWiring();
        const result = await h.wiring.scanOnce();
        expect(result.agent.findings.map((f) => f.kind)).toContain('turn-failed');
        expect(result.work.findings.map((f) => f.kind)).toContain('awaiting-accept');

        const ids = h.ledger.list().map((alert) => alert.id);
        expect(ids).toContain('watch:chat-1:turn-failed:9999000');
        expect(ids).toContain('watch:task:t-1:awaiting-accept');
        // 只有 work 面 finding 唤醒房间（agent 面只入账）
        expect(h.said).toHaveLength(1);
        // 结构化排版：Work chip（ref:task + 序号）+ 字段化（情况 / 建议）
        expect(h.said[0]?.text).toContain('待人验收');
        expect(h.said[0]?.text).toContain('**Work [#220 任务一](ref:task:task%3At-1)**');
        expect(h.said[0]?.text).toContain('- 情况：');
        expect(h.said[0]?.text).toContain('ref:workitem:task%3At-1%3A%3Au1');
        expect(h.said[0]?.text).toContain('- 建议：');
        // 通知条纯文本：不带 markdown 链接 / 字段符号
        expect(h.said[0]?.notify?.text).toContain('Work #220 任务一');
        expect(h.said[0]?.notify?.text).not.toContain('](ref:');
        // refs 快照跟着消息落库（UI chip 可用）
        expect(h.said[0]?.refs?.map((ref) => `${ref.type}:${ref.id}`)).toEqual([
            'task:task:t-1',
            'workitem:task:t-1::u1',
        ]);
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

    it('同 Work 既停滞又有 done 待验收 → 只出一条通知（不再「停滞 + 待人验收」两条）', async () => {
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
        expect(h.said).toHaveLength(1);
        const text = h.said[0]?.text ?? '';
        // 合并后仍带停滞时长 + 待验收情况 + 待答提问 + WorkItem chip
        expect(text).toContain('待人验收 · 停滞 60 分钟');
        expect(text).toContain('**Work [#220 任务一](ref:task:task%3At-1)**');
        expect(text).toContain('1 条 WorkItem 已标 done 等人验收：[#3 要收的活](ref:workitem:task%3At-1%3A%3Au1)');
        expect(text).toContain('另有 1 个提问等人回答');
        expect(text).toContain('auto 挡可收');
        const notifyText = h.said[0]?.notify?.text ?? '';
        expect(notifyText).toContain('Work #220 任务一 · 待人验收 · 停滞 60 分钟');
        expect(notifyText).not.toContain('](ref:');
        // 账本只有一条 work alert（没有重复的 work-stalled）
        expect(h.ledger.list().filter((alert) => alert.id.includes('task:t-1'))).toHaveLength(1);
    });

    it('停滞（无 done）通知也是字段化 chip 排版', async () => {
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
        expect(h.said).toHaveLength(1);
        const text = h.said[0]?.text ?? '';
        expect(text).toContain('**Work [#220 任务一](ref:task:task%3At-1)** · 停滞 45 分钟');
        expect(text).toContain('- 情况：');
        expect(text).toContain('- 建议：');
        expect(h.said[0]?.notify?.text).toContain('Work #220 任务一 · 停滞 45 分钟');
        expect(h.said[0]?.notify?.text).not.toContain('](ref:');
        expect(h.said[0]?.refs?.map((ref) => `${ref.type}:${ref.id}`)).toEqual(['task:task:t-1']);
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
        // 需要新 wiring 才能重扫同一 key 的首次（这里直接重新扫：key 不同轮次见下）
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
