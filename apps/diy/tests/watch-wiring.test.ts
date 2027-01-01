// watch-wiring.test.ts —— 观测巡检装配（Work #338 u5；#347 u1：状态式收件箱 v0 lab 原型）。
//
// 判据：
//   · finding → 收件箱 incident（3 种 kind：stalled / ask_pending / ready；fingerprint = kind+subject，不含阈值）
//     — Work 面：work-stalled → stalled:work:<id>，awaiting-accept / work-complete → ready:work:<id>；
//     — agent 面：session-stuck / turn-failed / consecutive-failures 合成 stalled:chat:<chatId>（差异在 evidence）；
//   · OS 通知只对 ask_pending（≥15min）首次发一次（notified_at 防重），其它只进收件箱、不进 alerts；
//   · 条件消失 → resolved（scope 不串：agent 不 resolve work）；parked 的 Work 不扫；
//   · 不往房间发消息、不唤醒任何 bot。

import { describe, expect, it } from 'vitest';

import { AlertLedger } from '@diy-agent/attention';
import type {
    ApplyWatchIncidentsInput,
    ApplyWatchIncidentsResult,
    WatchIncidentPresent,
    WatchIncidentRecord,
} from '@diy-agent/entity-runtime';
import { defaultFlowCatalog } from '@diy-agent/protocol';

import { mountWatchWiring, type WatchWiringDeps, type WatchWiringStorePort } from '../server/watch-wiring';

const NOW = 10_000_000;

interface FakeIncidents {
    apply(input: ApplyWatchIncidentsInput): ApplyWatchIncidentsResult;
    markNotified(fingerprint: string, at: number): void;
    get(fingerprint: string): WatchIncidentRecord | undefined;
    all(): WatchIncidentRecord[];
}

function fakeIncidentStore(): FakeIncidents {
    const rows = new Map<string, WatchIncidentRecord>();
    const apply = (input: ApplyWatchIncidentsInput): ApplyWatchIncidentsResult => {
        const result: ApplyWatchIncidentsResult = {
            newFingerprints: [],
            reopenedFingerprints: [],
            resolvedFingerprints: [],
            notifyAskFingerprints: [],
            changed: false,
        };
        const presentFps = new Set<string>();
        const fresh = (item: WatchIncidentPresent): WatchIncidentRecord => ({
            fingerprint: item.fingerprint,
            kind: item.kind,
            subjectKind: item.subjectKind,
            subjectId: item.subjectId,
            workId: item.workId ?? null,
            workNumber: item.workNumber ?? null,
            projectId: item.projectId ?? null,
            sessionId: item.sessionId ?? null,
            title: item.title,
            evidence: item.evidence ?? {},
            status: 'open',
            ignoreReason: null,
            firstSeenAt: input.at,
            lastSeenAt: input.at,
            count: 1,
            notifiedAt: null,
            resolvedAt: null,
            ignoredAt: null,
            updatedAt: input.at,
        });
        for (const item of input.present) {
            if (presentFps.has(item.fingerprint)) continue;
            presentFps.add(item.fingerprint);
            const existing = rows.get(item.fingerprint);
            if (existing === undefined) {
                rows.set(item.fingerprint, fresh(item));
                result.newFingerprints.push(item.fingerprint);
                result.changed = true;
                if (item.kind === 'ask_pending') result.notifyAskFingerprints.push(item.fingerprint);
                continue;
            }
            if (existing.status === 'resolved') {
                if (existing.ignoreReason === 'handled') {
                    existing.title = item.title;
                    existing.evidence = item.evidence ?? {};
                    existing.lastSeenAt = input.at;
                    existing.updatedAt = input.at;
                    result.changed = true;
                    continue;
                }
                rows.set(item.fingerprint, fresh(item));
                result.reopenedFingerprints.push(item.fingerprint);
                result.changed = true;
                if (item.kind === 'ask_pending') result.notifyAskFingerprints.push(item.fingerprint);
                continue;
            }
            if (existing.status === 'ignored') {
                existing.title = item.title;
                existing.evidence = item.evidence ?? {};
                existing.lastSeenAt = input.at;
                existing.updatedAt = input.at;
                result.changed = true;
                continue;
            }
            existing.title = item.title;
            existing.evidence = item.evidence ?? {};
            existing.lastSeenAt = input.at;
            existing.count += 1;
            existing.updatedAt = input.at;
            if (existing.notifiedAt === null && item.kind === 'ask_pending') {
                result.notifyAskFingerprints.push(item.fingerprint);
            }
        }
        for (const row of rows.values()) {
            if (row.status !== 'open') continue;
            if (!input.kinds.includes(row.kind)) continue;
            if (input.subjectKinds !== undefined && !input.subjectKinds.includes(row.subjectKind)) continue;
            if (presentFps.has(row.fingerprint)) continue;
            row.status = 'resolved';
            row.resolvedAt = input.at;
            row.updatedAt = input.at;
            result.resolvedFingerprints.push(row.fingerprint);
            result.changed = true;
        }
        return result;
    };
    return {
        apply,
        markNotified(fingerprint, at) {
            const row = rows.get(fingerprint);
            if (row !== undefined) row.notifiedAt = at;
        },
        get: (fingerprint) => rows.get(fingerprint),
        all: () => [...rows.values()],
    };
}

const baseWork = (over: Record<string, unknown> = {}) => ({
    id: 'task:t-1',
    number: 220,
    title: '任务一',
    projectId: 'proj:p1',
    flowId: 'dev',
    flowCurrent: null,
    approvalMode: null,
    status: 'open',
    closedAt: null,
    reviewState: 'not_requested',
    updatedAt: NOW - 1000,
    intent: 'active',
    ...over,
});

interface WiringSetup {
    listWorks?: WatchWiringStorePort['listWorks'];
    listWorkItems?: WatchWiringStorePort['listWorkItems'];
    pendingAsks?: Array<{ askId: string; chatId: string; at: number; question: string }>;
    queued?: Record<string, number>;
    runningOf?: WatchWiringDeps['runningOf'];
    activityAtOf?: WatchWiringDeps['activityAtOf'];
    turnOf?: WatchWiringDeps['turnOf'];
    now?: () => number;
}

function setup(over: WiringSetup = {}) {
    const now = over.now ?? ((): number => NOW);
    const ledger = new AlertLedger({ now });
    let broadcasts = 0;
    const incidents = fakeIncidentStore();
    const pendingAsks = over.pendingAsks ?? [];
    let queued = over.queued ?? {};
    const store: WatchWiringStorePort = {
        listChats: async () => [{ id: 'chat-1', botId: 'b1', data: { title: '房间一' } }],
        listWorks: over.listWorks ?? (async () => [baseWork()]),
        listWorkItems:
            over.listWorkItems ??
            (async () => [{ id: 'u1', number: 1, workitem: 'WorkItem u1', status: 'done' as const, updatedAt: NOW - 1000 }]),
        lastItemAtByChat: async () => ({ 'chat-1': NOW - 1000 }),
        pendingAsksByChat: async () => ({}),
        queuedByChat: async () => queued,
        sessionOfBot: async () => null,
        reads: { pendingAsks: async () => pendingAsks },
        applyWatchIncidents: async (input) => incidents.apply(input),
        markWatchIncidentNotified: async (fingerprint, at) => incidents.markNotified(fingerprint, at),
    };
    const wiring = mountWatchWiring({
        store,
        context: () => ({ catalog: defaultFlowCatalog(), approvalMode: 'auto' }),
        alertLedger: () => ledger,
        broadcastActivity: () => {
            broadcasts += 1;
        },
        onWake: () => undefined,
        runningOf: over.runningOf ?? (async () => false),
        activityAtOf: over.activityAtOf ?? (() => undefined),
        turnOf: over.turnOf ?? (async () => ({ outcome: 'failed' as const, at: NOW - 1000, message: 'boom' })),
        executorActivityOf: async () => ({ running: false, queued: 0, broken: false }),
        workRoomIdOf: async () => 'room-work',
        workRoomRunningOf: () => false,
        now,
    });
    return {
        wiring,
        ledger,
        incidents,
        broadcasts: () => broadcasts,
        pendingAsks,
        setQueued: (next: Record<string, number>) => {
            queued = next;
        },
    };
}

describe('mountWatchWiring（状态式收件箱）', () => {
    it('finding → 3 种 kind 的 incident；其它不进 alerts（只有 ask_pending 才发 OS 通知）', async () => {
        const h = setup();
        const result = await h.wiring.scanOnce();
        expect(result.agent.findings.map((f) => f.kind)).toContain('turn-failed');
        expect(result.work.findings.map((f) => f.kind)).toContain('awaiting-accept');

        // agent 面 turn-failed → stalled:chat:chat-1（差异放 evidence）
        const chatStalled = h.incidents.get('stalled:chat:chat-1');
        expect(chatStalled?.kind).toBe('stalled');
        expect(chatStalled?.subjectKind).toBe('chat');
        expect((chatStalled?.evidence as { lastTurn?: { outcome?: string } }).lastTurn?.outcome).toBe('failed');

        // work awaiting-accept → ready:work:task:t-1
        const ready = h.incidents.get('ready:work:task:t-1');
        expect(ready?.kind).toBe('ready');
        expect(ready?.subjectKind).toBe('work');
        expect(ready?.workNumber).toBe(220);
        expect(ready?.projectId).toBe('proj:p1');
        expect((ready?.evidence as { doneCount?: number }).doneCount).toBe(1);
        expect(ready?.title).toContain('Work #220 任务一');

        // 其它 kind 只进收件箱：alerts 账本空着
        expect(h.ledger.list()).toEqual([]);
        expect(h.broadcasts()).toBeGreaterThan(0);
    });

    it('条件消失 → 对应 open 的 incident 自动 resolved（scope 不串）', async () => {
        let items: Array<{
            id: string;
            number: number;
            workitem: string;
            status: 'open' | 'done' | 'closed';
            updatedAt: number;
        }> = [{ id: 'u1', number: 1, workitem: 'WorkItem u1', status: 'done', updatedAt: NOW - 1000 }];
        let outcome: 'failed' | undefined = 'failed';
        const h = setup({
            listWorkItems: async () => items,
            turnOf: async () => (outcome === undefined ? undefined : { outcome, at: NOW - 1000 }),
        });
        await h.wiring.scanOnce();
        expect(h.incidents.get('ready:work:task:t-1')?.status).toBe('open');
        expect(h.incidents.get('stalled:chat:chat-1')?.status).toBe('open');

        // 第二轮：WorkItem 没了（ready 消失）+ 上一轮正常（stalled 消失）
        items = [];
        outcome = undefined;
        await h.wiring.scanOnce();
        expect(h.incidents.get('ready:work:task:t-1')?.status).toBe('resolved');
        expect(h.incidents.get('stalled:chat:chat-1')?.status).toBe('resolved');
    });

    it('同一 chat 有待答 ask 时不额外报 stalled（只留 ask_pending；Work #347 u1 回归）', async () => {
        const h = setup({
            pendingAsks: [{ askId: 'a1', chatId: 'chat-1', at: NOW - 20 * 60_000, question: '要不要重启' }],
            turnOf: async () => ({ outcome: 'failed' as const, at: NOW - 1000, message: 'boom' }),
            listWorks: async () => [],
            listWorkItems: async () => [],
        });
        await h.wiring.scanAsks();
        const result = await h.wiring.scanOnce();
        expect(result.agent.findings.map((f) => f.kind)).toContain('turn-failed');
        expect(h.incidents.get('ask_pending:chat:chat-1')?.status).toBe('open');
        expect(h.incidents.get('stalled:chat:chat-1')).toBeUndefined();
    });

    it('parked 的 Work 不扫（watch 只扫 open && intent=active）', async () => {
        const h = setup({ listWorks: async () => [baseWork({ intent: 'parked' })], turnOf: async () => undefined });
        const result = await h.wiring.scanOnce();
        expect(result.work.findings).toEqual([]);
        expect(h.incidents.all()).toEqual([]);
    });

    it('ask_pending：≥15min 入箱 + 首次只发一次 OS 通知（notified_at 防重）；答完 → resolved + 摘 alert', async () => {
        const h = setup({
            pendingAsks: [{ askId: 'a1', chatId: 'chat-1', at: NOW - 20 * 60_000, question: '要不要重启' }],
            turnOf: async () => undefined,
            listWorks: async () => [],
        });
        await h.wiring.scanAsks();
        const ask = h.incidents.get('ask_pending:chat:chat-1');
        expect(ask?.kind).toBe('ask_pending');
        expect(ask?.status).toBe('open');
        expect(ask?.notifiedAt).toBe(NOW);
        expect((ask?.evidence as { asks: Array<{ question: string }> }).asks[0]?.question).toBe('要不要重启');
        expect(h.ledger.list()).toHaveLength(1);
        expect(h.ledger.list()[0]?.title).toContain('有提问等你回答');
        expect(h.broadcasts()).toBeGreaterThan(0);

        // 第二轮：还在等 → 不再发通知（alert 还是 1 条）
        await h.wiring.scanAsks();
        expect(h.ledger.list()).toHaveLength(1);

        // 答完了 → resolved + alert 被摘掉
        h.pendingAsks.length = 0;
        await h.wiring.scanAsks();
        expect(h.incidents.get('ask_pending:chat:chat-1')?.status).toBe('resolved');
        expect(h.ledger.list()).toEqual([]);
    });

    it('等 ask / 排队的会话不算 running（runningOf=true 也不报 session-stuck）', async () => {
        const h = setup({
            runningOf: async () => true,
            activityAtOf: () => NOW - 10_000_000,
            queued: { 'chat-1': 1 },
            turnOf: async () => undefined,
            listWorks: async () => [],
            listWorkItems: async () => [],
        });
        const first = await h.wiring.scanOnce();
        expect(first.agent.findings.map((f) => f.kind)).not.toContain('session-stuck');

        h.setQueued({});
        const h2 = setup({
            runningOf: async () => true,
            activityAtOf: () => NOW - 10_000_000,
            turnOf: async () => undefined,
            listWorks: async () => [],
            listWorkItems: async () => [],
        });
        const second = await h2.wiring.scanOnce();
        expect(second.agent.findings.map((f) => f.kind)).toContain('session-stuck');
    });
});
