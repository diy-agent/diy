// supervisor.test.ts —— 监督器：事件驱动 + 定时兜底 + 通知去重/抑制 + 自动挡（重读 / 授权 / CAS / 幂等）。
// 全内存（假读端口 / 假通知 / 假动作），不碰 SQLite。2026-12-28 批退役后 Work 级。
import { describe, expect, it } from 'vitest';

import {
    createFlowLoopSupervisor,
    type FlowLoopActionPort,
    type FlowLoopEventSourcePort,
    type FlowLoopReaderPort,
    type FlowLoopSettings,
    type FlowLoopWorkSnapshot,
    type FlowLoopTrigger,
} from '../src/index';
import { context, worker, readySnapshot, workSnapshot } from './fixtures';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Harness {
    snapshots: Map<string, FlowLoopWorkSnapshot>;
    texts: Array<{ workId: string; text: string; kind: string }>;
    acceptCalls: Array<{ workId: string; expectedCas: string }>;
    closeCalls: Array<{ workId: string; expectedCas: string }>;
    authCalls: Array<{ workId: string }>;
    settings: FlowLoopSettings;
    reader: FlowLoopReaderPort;
    actions: FlowLoopActionPort;
}

function makeHarness(overrides: Partial<Harness> = {}): Harness {
    const snapshots = overrides.snapshots ?? new Map<string, FlowLoopWorkSnapshot>();
    const texts: Harness['texts'] = [];
    const acceptCalls: Harness['acceptCalls'] = [];
    const closeCalls: Harness['closeCalls'] = [];
    const authCalls: Harness['authCalls'] = [];
    const reader: FlowLoopReaderPort = {
        listWorkIds: async () => [...snapshots.keys()],
        readWork: async (workId) => snapshots.get(workId),
        readContext: async () => context(),
    };
    const actions: FlowLoopActionPort = {
        accept: async (input) => {
            acceptCalls.push({ workId: input.workId, expectedCas: input.expectedCas });
            return { state: 'accepted', closed: ['u1'] };
        },
        close: async (input) => {
            closeCalls.push({ workId: input.workId, expectedCas: input.expectedCas });
            return { state: 'closed-work' };
        },
    };
    return {
        snapshots,
        texts,
        acceptCalls,
        closeCalls,
        authCalls,
        settings: {
            readonly: true,
            autoAccept: false,
            notify: true,
            staleAfterMs: 1000,
            scanIntervalMs: 0,
        },
        reader,
        actions,
        ...overrides,
    };
}

const t0 = 1_000_000_000;
const staleReady = (): FlowLoopWorkSnapshot =>
    readySnapshot({ activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 } });

describe('flow-loop supervisor：只读模式 + 通知去重', () => {
    it('只读（settings.readonly=true）：只记录 findings（status），不通知、不写账', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            notifier: { notify: (input) => void h.texts.push({ workId: input.finding.workId, text: input.text, kind: input.finding.kind }) },
            actions: h.actions,
            authorization: { allowAccept: async () => true },
        });
        const result = await supervisor.scan({ kind: 'manual' });
        expect(result.findings.map((item) => item.kind)).toContain('awaiting-accept');
        expect(result.notified).toEqual([]);
        expect(result.actions).toEqual([]);
        expect(h.texts).toEqual([]);
        expect(h.acceptCalls).toEqual([]);
        expect(supervisor.status().findings.length).toBeGreaterThan(0);
    });

    it('非只读 + 通知开启：按指纹去重（同指纹只通知一次，再久也不重发；状态变了立即重发；消失后再出现重发）', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        let clock = t0;
        h.settings.readonly = false;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => clock,
            notifier: { notify: (input) => void h.texts.push({ workId: input.finding.workId, text: input.text, kind: input.finding.kind }) },
        });
        const first = await supervisor.scan();
        expect(first.notified).toHaveLength(1);
        expect(h.texts).toHaveLength(1);
        expect(h.texts[0]?.text.startsWith('【flow-loop】')).toBe(true);

        clock += 1000;
        const second = await supervisor.scan();
        expect(second.notified).toEqual([]);
        expect(second.suppressedNotifications).toBe(1);
        expect(h.texts).toHaveLength(1);

        // 很久之后（远超旧冷却期）同指纹仍在 → 仍不重发（长期 finding 不按时间刷屏）
        clock = t0 + 24 * 60 * 60 * 1000;
        const third = await supervisor.scan();
        expect(third.notified).toEqual([]);
        expect(third.suppressedNotifications).toBe(1);
        expect(h.texts).toHaveLength(1);

        // 状态变了（flow 变待评估）→ 指纹变 → 立即通知
        clock += 2;
        h.snapshots.set(
            'task:t-001',
            readySnapshot({
                work: { id: 'task:t-001', title: '任务一', flowId: 'dev', flowCurrent: '__assess__', approvalMode: null, closed: false },
                activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 },
            }),
        );
        const fourth = await supervisor.scan();
        expect(fourth.findings.some((item) => item.kind === 'assess-needed')).toBe(true);
        expect(fourth.notified.map((item) => item.kind)).toContain('assess-needed');

        clock += 10;
        h.snapshots.set('task:t-001', staleReady());
        const fifth = await supervisor.scan();
        expect(fifth.notified.map((item) => item.kind)).toContain('awaiting-accept');
        expect(h.texts).toHaveLength(4);

        // 同一任务从快照里消失（finding 消失）→ 再回来时同指纹算新事，要重发
        clock += 10;
        h.snapshots.delete('task:t-001');
        await supervisor.scan();
        h.snapshots.set('task:t-001', staleReady());
        const seventh = await supervisor.scan();
        expect(seventh.notified.map((item) => item.kind)).toContain('awaiting-accept');
        expect(h.texts).toHaveLength(5);
    });

    it('长期停滞：同 fingerprint 跨多次扫描、跨很久都只通知一次；blockedBy 变了才重发', async () => {
        const stalledSnapshot = (snapWorker: FlowLoopWorkSnapshot['worker'] = null): FlowLoopWorkSnapshot =>
            workSnapshot({
                activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 },
                worker: snapWorker,
            });
        const h = makeHarness({ snapshots: new Map([['task:t-001', stalledSnapshot()]]) });
        let clock = t0;
        h.settings.readonly = false;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => clock,
            notifier: {
                notify: (input) =>
                    void h.texts.push({ workId: input.finding.workId, text: input.text, kind: input.finding.kind }),
            },
        });

        const first = await supervisor.scan();
        expect(first.notified.map((item) => item.kind)).toContain('stalled');
        const sent = h.texts.length;

        // 之后每 10 分钟扫一次、连扫 6 次（1 小时）→ 完全不重发
        for (let i = 0; i < 6; i += 1) {
            clock += 10 * 60 * 1000;
            const result = await supervisor.scan();
            expect(result.notified).toEqual([]);
            expect(result.suppressedNotifications).toBeGreaterThan(0);
        }
        expect(h.texts).toHaveLength(sent);

        // blockedBy 变了（无进展 → 等子任务）→ 指纹变 → 通知一次，之后又不重发
        clock += 10 * 60 * 1000;
        h.snapshots.set('task:t-001', stalledSnapshot(worker()));
        const changed = await supervisor.scan();
        expect(changed.notified.map((item) => item.kind)).toContain('stalled');
        expect(h.texts).toHaveLength(sent + 1);
        clock += 10 * 60 * 1000;
        const settled = await supervisor.scan();
        expect(settled.notified).toEqual([]);
        expect(h.texts).toHaveLength(sent + 1);
    });

    it('通知失败不吞：记 errors，不更新去重记录（下一轮会重试）', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        h.settings.readonly = false;
        let fail = true;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            notifier: {
                notify: () => {
                    if (fail) throw new Error('boom');
                },
            },
        });
        const first = await supervisor.scan();
        expect(first.errors.some((item) => item.message.includes('通知失败'))).toBe(true);
        expect(first.notified).toEqual([]);
        fail = false;
        const second = await supervisor.scan();
        expect(second.notified).toHaveLength(1);
    });
});

describe('flow-loop supervisor：自动挡（授权内）', () => {
    const autoSettings = (over: Partial<FlowLoopSettings> = {}): FlowLoopSettings => ({
        readonly: false,
        autoAccept: true,
        notify: false,
        staleAfterMs: 1000,
        scanIntervalMs: 0,
        ...over,
    });

    it('非只读但 autoAccept 关 → 不尝试 accept', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        h.settings.readonly = false;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: { allowAccept: async () => true },
        });
        const result = await supervisor.scan();
        expect(result.actions).toEqual([]);
        expect(h.acceptCalls).toEqual([]);
    });

    it('只读 + autoAccept 开 → 仍不动作（只读优先）', async () => {
        const h = makeHarness({
            snapshots: new Map([['task:t-001', staleReady()]]),
            settings: autoSettings({ readonly: true }),
        });
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: { allowAccept: async () => true },
        });
        const result = await supervisor.scan();
        expect(result.actions).toEqual([]);
        expect(h.acceptCalls).toEqual([]);
    });

    it('满足条件：重读 → 授权检查 → actions.accept(expectedCas) → accepted；同 CAS 不重复动作（幂等）', async () => {
        const h = makeHarness({
            snapshots: new Map([['task:t-001', staleReady()]]),
            settings: autoSettings(),
        });
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: {
                allowAccept: async (input) => {
                    h.authCalls.push({ workId: input.finding.workId });
                    return true;
                },
            },
        });
        const first = await supervisor.scan();
        expect(first.actions[0]).toMatchObject({ workId: 'task:t-001', state: 'accepted' });
        expect(h.acceptCalls).toHaveLength(1);
        expect(h.authCalls).toHaveLength(1);
        const second = await supervisor.scan();
        expect(second.actions[0]).toMatchObject({ state: 'skipped' });
        expect(h.acceptCalls).toHaveLength(1);
    });

    it('CAS 失配：发现后账本变了（重读结果不同）→ 不调 actions，记 cas-mismatch', async () => {
        const snapshots = new Map([['task:t-001', staleReady()]]);
        const h = makeHarness({ snapshots, settings: autoSettings() });
        const reader: FlowLoopReaderPort = {
            ...h.reader,
            readWork: async (workId) => {
                // 第一次读（evaluateWork）给旧状态；之后重读给新状态
                const calls = (reader as unknown as { n?: number }).n ?? 0;
                (reader as unknown as { n?: number }).n = calls + 1;
                return calls === 0 ? snapshots.get(workId) : readySnapshot({ workItems: [reqDone(2_000)] });
            },
        };
        const supervisor = createFlowLoopSupervisor({
            reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: { allowAccept: async () => true },
        });
        const result = await supervisor.scan();
        expect(result.actions[0]).toMatchObject({ state: 'cas-mismatch' });
        expect(h.acceptCalls).toEqual([]);
    });

    it('授权拒绝 → unauthorized，不调 actions；缺授权端口 → 宁可不动作', async () => {
        const h = makeHarness({
            snapshots: new Map([['task:t-001', staleReady()]]),
            settings: autoSettings(),
        });
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: { allowAccept: async () => false },
        });
        const result = await supervisor.scan();
        expect(result.actions[0]?.state).toBe('unauthorized');
        expect(h.acceptCalls).toEqual([]);

        const noAuth = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
        });
        const result2 = await noAuth.scan();
        expect(result2.actions[0]?.state).toBe('unauthorized');
        expect(h.acceptCalls).toEqual([]);
    });

    it('动作返回 error → 记 error，冷却后可重试；动作抛错被收进 errors', async () => {
        const h = makeHarness({
            snapshots: new Map([['task:t-001', staleReady()]]),
            settings: autoSettings(),
        });
        let mode: 'error' | 'throw' | 'ok' = 'error';
        const actions: FlowLoopActionPort = {
            accept: async () => {
                if (mode === 'throw') throw new Error('boom');
                if (mode === 'error') return { state: 'error', reason: 'x' };
                return { state: 'accepted', closed: ['u1'] };
            },
        };
        let clock = t0;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => clock,
            actions,
            authorization: { allowAccept: async () => true },
        });
        const first = await supervisor.scan();
        expect(first.actions[0]?.state).toBe('error');
        mode = 'throw';
        const second = await supervisor.scan();
        expect(second.actions[0]?.state).toBe('skipped');
        clock += 60_001;
        const third = await supervisor.scan();
        expect(third.actions[0]?.state).toBe('error');
        expect(third.errors.some((item) => item.message.includes('boom'))).toBe(true);
        mode = 'ok';
        clock += 60_001;
        const fourth = await supervisor.scan();
        expect(fourth.actions[0]?.state).toBe('accepted');
    });
});

function reqDone(updatedAt: number): FlowLoopWorkSnapshot['workItems'][number] {
    return { id: 'u1', workitem: 'WorkItem u1', status: 'done', updatedAt };
}

function closedReady(): FlowLoopWorkSnapshot {
    return readySnapshot({ workItems: [{ id: 'u1', workitem: 'WorkItem u1', status: 'closed', updatedAt: 1_000 }] });
}

describe('flow-loop supervisor：自动挡归档 Work（close）', () => {
    const autoSettings = (over: Partial<FlowLoopSettings> = {}): FlowLoopSettings => ({
        readonly: false,
        autoAccept: true,
        notify: false,
        staleAfterMs: 1000,
        scanIntervalMs: 0,
        ...over,
    });

    it('在办执行者：review_state=pending / 会话在跑挡 close；只派了 worker 但空闲不挡 close', async () => {
        // 只是派了 worker（空闲、未交审）不算在办 → 不挡归档（不能写成 worker_bot_id 非空）
        const idleAssigned = { ...closedReady(), worker: worker({ running: false, queued: 0, reviewState: 'not_requested' }) };
        const hDead = makeHarness({ snapshots: new Map([['task:t-001', idleAssigned]]), settings: autoSettings() });
        const deadSupervisor = createFlowLoopSupervisor({
            reader: hDead.reader,
            settings: () => hDead.settings,
            now: () => t0,
            actions: hDead.actions,
            authorization: { allowAccept: async () => true, allowClose: async () => true },
        });
        const deadResult = await deadSupervisor.scan();
        expect(deadResult.actions[0]).toMatchObject({ action: 'close', state: 'closed-work', workId: 'task:t-001' });
        expect(hDead.closeCalls).toHaveLength(1);

        // 评审 pending（在办）仍挡
        const pending = { ...closedReady(), worker: worker({ reviewState: 'pending' }) };
        const hPending = makeHarness({ snapshots: new Map([['task:t-001', pending]]), settings: autoSettings() });
        const pendingSupervisor = createFlowLoopSupervisor({
            reader: hPending.reader,
            settings: () => hPending.settings,
            now: () => t0,
            actions: hPending.actions,
            authorization: { allowAccept: async () => true, allowClose: async () => true },
        });
        const pendingResult = await pendingSupervisor.scan();
        expect(pendingResult.findings.some((item) => item.kind === 'work-complete')).toBe(false);
        expect(pendingResult.actions).toEqual([]);
        expect(hPending.closeCalls).toEqual([]);

        // 会话在跑（在办）仍挡
        const running = { ...closedReady(), worker: worker({ running: true }) };
        const hActive = makeHarness({ snapshots: new Map([['task:t-001', running]]), settings: autoSettings() });
        const activeSupervisor = createFlowLoopSupervisor({
            reader: hActive.reader,
            settings: () => hActive.settings,
            now: () => t0,
            actions: hActive.actions,
            authorization: { allowAccept: async () => true, allowClose: async () => true },
        });
        const activeResult = await activeSupervisor.scan();
        expect(activeResult.findings.some((item) => item.kind === 'work-complete')).toBe(false);
        expect(activeResult.actions).toEqual([]);
        expect(hActive.closeCalls).toEqual([]);
    });

    it('全部闭环 + auto 挡：重读 + 授权 + CAS → actions.close；同 CAS 幂等不重复', async () => {
        const h = makeHarness({
            snapshots: new Map([['task:t-001', closedReady()]]),
            settings: autoSettings(),
        });
        let closeAuth = 0;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: {
                allowAccept: async () => true,
                allowClose: async () => {
                    closeAuth += 1;
                    return true;
                },
            },
        });
        const first = await supervisor.scan();
        expect(first.actions[0]).toMatchObject({ action: 'close', state: 'closed-work', workId: 'task:t-001' });
        expect(h.closeCalls).toHaveLength(1);
        expect(closeAuth).toBe(1);
        const second = await supervisor.scan();
        expect(second.actions[0]).toMatchObject({ action: 'close', state: 'skipped' });
        expect(h.closeCalls).toHaveLength(1);
    });

    it('只读 / autoAccept 关 / 授权拒绝 → 不调 close', async () => {
        for (const settings of [autoSettings({ readonly: true }), autoSettings({ autoAccept: false })]) {
            const h = makeHarness({ snapshots: new Map([['task:t-001', closedReady()]]), settings });
            const supervisor = createFlowLoopSupervisor({
                reader: h.reader,
                settings: () => h.settings,
                now: () => t0,
                actions: h.actions,
                authorization: { allowAccept: async () => true },
            });
            const result = await supervisor.scan();
            expect(result.actions).toEqual([]);
            expect(h.closeCalls).toEqual([]);
        }
        const h = makeHarness({ snapshots: new Map([['task:t-001', closedReady()]]), settings: autoSettings() });
        const denied = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: { allowAccept: async () => true, allowClose: async () => false },
        });
        const result = await denied.scan();
        expect(result.actions[0]?.state).toBe('unauthorized');
        expect(h.closeCalls).toEqual([]);
    });
});

describe('flow-loop supervisor：触发 / 端口事件', () => {
    it('trigger 去抖合并：连续推 N 条事件只触发一次扫描', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            debounceMs: 20,
        });
        supervisor.trigger({ kind: 'event' });
        supervisor.trigger({ kind: 'event' });
        supervisor.trigger({ kind: 'event' });
        await sleep(60);
        expect(supervisor.status().scanCount).toBe(1);
        supervisor.stop();
    });

    it('sources 订阅：事件源推 trigger → 扫描；stop() 退订并停定时器', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        let listener: ((trigger: FlowLoopTrigger) => void) | undefined;
        let unsubscribed = false;
        const source: FlowLoopEventSourcePort = {
            onTrigger: (next) => {
                listener = next;
                return () => {
                    unsubscribed = true;
                };
            },
        };
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            debounceMs: 5,
            sources: [source],
        });
        supervisor.start();
        await sleep(30);
        expect(supervisor.status().scanCount).toBe(1);
        listener?.({ kind: 'ledger' });
        await sleep(40);
        expect(supervisor.status().scanCount).toBe(2);
        supervisor.stop();
        expect(unsubscribed).toBe(true);
    });

    it('读端口出错：单任务失败不影响其他任务；error 记进结果', async () => {
        const h = makeHarness({
            snapshots: new Map([['task:bad', staleReady()], ['task:good', staleReady()]]),
        });
        const reader: FlowLoopReaderPort = {
            ...h.reader,
            readWork: async (workId) => {
                if (workId === 'task:bad') throw new Error('db down');
                return h.snapshots.get(workId);
            },
        };
        const supervisor = createFlowLoopSupervisor({ reader, settings: () => h.settings, now: () => t0 });
        const result = await supervisor.scan();
        expect(result.worksScanned).toBe(1);
        expect(result.errors.some((item) => item.workId === 'task:bad')).toBe(true);
        expect(result.findings.some((item) => item.workId === 'task:t-001')).toBe(true);
    });

    it('执行者会话在跑：stalled 的 busy 并入 worker.running/queued → 不报 stalled；空闲才报', async () => {
        const running = makeHarness({
            snapshots: new Map([
                [
                    'task:t-001',
                    workSnapshot({
                        activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 },
                        worker: worker({ running: true }),
                    }),
                ],
            ]),
        });
        const runningSupervisor = createFlowLoopSupervisor({
            reader: running.reader,
            settings: () => running.settings,
            now: () => t0,
        });
        const runningResult = await runningSupervisor.scan();
        expect(runningResult.findings.some((item) => item.kind === 'stalled')).toBe(false);

        const queued = makeHarness({
            snapshots: new Map([
                [
                    'task:t-001',
                    workSnapshot({
                        activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 },
                        worker: worker({ queued: 1 }),
                    }),
                ],
            ]),
        });
        const queuedSupervisor = createFlowLoopSupervisor({
            reader: queued.reader,
            settings: () => queued.settings,
            now: () => t0,
        });
        const queuedResult = await queuedSupervisor.scan();
        expect(queuedResult.findings.some((item) => item.kind === 'stalled')).toBe(false);

        const idle = makeHarness({
            snapshots: new Map([
                [
                    'task:t-001',
                    workSnapshot({
                        activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 },
                        worker: worker({ running: false, queued: 0 }),
                    }),
                ],
            ]),
        });
        const idleSupervisor = createFlowLoopSupervisor({
            reader: idle.reader,
            settings: () => idle.settings,
            now: () => t0,
        });
        const idleResult = await idleSupervisor.scan();
        const stalled = idleResult.findings.find((item) => item.kind === 'stalled');
        expect(stalled?.blockedBy?.kind).toBe('no-progress');
        expect(stalled?.blockedBy?.reason).toContain('换执行者');
    });
});
