// supervisor.test.ts —— 监督器：事件驱动 + 定时兜底 + 通知去重/抑制 + 自动挡（重读 / 授权 / CAS / 幂等）。
// 全内存（假读端口 / 假通知 / 假动作），不碰 SQLite。
import { describe, expect, it } from 'vitest';

import {
    createFlowLoopSupervisor,
    type FlowLoopAcceptOutcome,
    type FlowLoopActionPort,
    type FlowLoopEventSourcePort,
    type FlowLoopReaderPort,
    type FlowLoopSettings,
    type FlowLoopTaskSnapshot,
    type FlowLoopTrigger,
} from '../src/index';
import { context, delegation, readyBatch, readySnapshot, taskSnapshot } from './fixtures';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Harness {
    snapshots: Map<string, FlowLoopTaskSnapshot>;
    texts: Array<{ taskId: string; text: string; kind: string }>;
    acceptCalls: Array<{ taskId: string; batchId: string; expectedCas: string }>;
    authCalls: Array<{ taskId: string; batchId: string }>;
    settings: FlowLoopSettings;
    reader: FlowLoopReaderPort;
    actions: FlowLoopActionPort;
}

function makeHarness(overrides: Partial<Harness> = {}): Harness {
    const snapshots = overrides.snapshots ?? new Map<string, FlowLoopTaskSnapshot>();
    const texts: Harness['texts'] = [];
    const acceptCalls: Harness['acceptCalls'] = [];
    const authCalls: Harness['authCalls'] = [];
    const reader: FlowLoopReaderPort = {
        listTaskIds: async () => [...snapshots.keys()],
        readTask: async (taskId) => snapshots.get(taskId),
        readContext: async () => context(),
    };
    const actions: FlowLoopActionPort = {
        accept: async (input) => {
            acceptCalls.push({
                taskId: input.taskId,
                batchId: input.batchId,
                expectedCas: input.expectedCas,
            });
            return { state: 'accepted', closed: ['u1'] };
        },
    };
    return {
        snapshots,
        texts,
        acceptCalls,
        authCalls,
        settings: {
            readonly: true,
            autoAccept: false,
            notify: true,
            staleAfterMs: 1000,
            scanIntervalMs: 0,
            notifyCooldownMs: 60_000,
        },
        reader,
        actions,
        ...overrides,
    };
}

const t0 = 1_000_000_000;
const staleReady = (): FlowLoopTaskSnapshot =>
    readySnapshot({ activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 } });

describe('flow-loop supervisor：只读默认 + 通知去重', () => {
    it('默认只读：只记录 findings（status），不通知、不写账', async () => {
        const h = makeHarness({
            snapshots: new Map([['task:t-001', staleReady()]]),
        });
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            notifier: { notify: (input) => void h.texts.push({ taskId: input.finding.taskId, text: input.text, kind: input.finding.kind }) },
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

    it('非只读 + 通知开启：按指纹去重（同指纹冷却抑制；状态变了立即重发；消失后再出现重发）', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        let clock = t0;
        h.settings.readonly = false;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => clock,
            notifier: { notify: (input) => void h.texts.push({ taskId: input.finding.taskId, text: input.text, kind: input.finding.kind }) },
        });

        const first = await supervisor.scan();
        expect(first.notified).toHaveLength(1);
        expect(h.texts).toHaveLength(1);
        expect(h.texts[0]?.text.startsWith('【flow-loop】')).toBe(true);

        // 同指纹 + 冷却期内 → 抑制
        clock += 1000;
        const second = await supervisor.scan();
        expect(second.notified).toEqual([]);
        expect(second.suppressedNotifications).toBe(1);
        expect(h.texts).toHaveLength(1);

        // 过了冷却 → 重新通知
        clock = t0 + 60_000 + 1;
        const third = await supervisor.scan();
        expect(third.notified).toHaveLength(1);
        expect(h.texts).toHaveLength(2);

        // 状态变了（modified 成了空格 / 变待评估）→ 指纹变 → 立即通知
        clock = t0 + 60_002;
        h.snapshots.set(
            'task:t-001',
            readySnapshot({
                batches: [readyBatch({ id: 'b1', flow: { current: '__assess__' } })],
                activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 },
            }),
        );
        const fourth = await supervisor.scan();
        expect(fourth.findings.some((item) => item.kind === 'assess-needed')).toBe(true);
        // awaiting-accept 消失 → 它的去重记录被摘掉；assess-needed 是新 key → 通知
        expect(fourth.notified.map((item) => item.kind)).toContain('assess-needed');

        // 再回到 awaiting-accept → 算新事，重新通知
        clock += 10;
        h.snapshots.set('task:t-001', staleReady());
        const fifth = await supervisor.scan();
        expect(fifth.notified.map((item) => item.kind)).toContain('awaiting-accept');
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
                    if (fail) throw new Error('投递失败');
                },
            },
        });
        const first = await supervisor.scan();
        expect(first.notified).toEqual([]);
        expect(first.errors[0]?.message).toContain('通知失败');
        fail = false;
        const second = await supervisor.scan();
        expect(second.notified).toHaveLength(1);
    });
});

describe('flow-loop supervisor：自动挡（独立开关 / 重读 / 授权 / CAS / 幂等）', () => {
    it('非只读但 autoAccept 关（默认）→ 不尝试 accept', async () => {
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
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        h.settings.readonly = true;
        h.settings.autoAccept = true;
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
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        h.settings.readonly = false;
        h.settings.autoAccept = true;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: {
                allowAccept: async (input) => {
                    h.authCalls.push({ taskId: input.finding.taskId, batchId: input.fresh.batches[0]!.id });
                    return true;
                },
            },
        });

        const first = await supervisor.scan();
        expect(h.authCalls).toHaveLength(1);
        expect(h.acceptCalls).toHaveLength(1);
        expect(first.actions[0]).toMatchObject({ taskId: 'task:t-001', batchId: 'b1', state: 'accepted' });
        expect(first.actions[0]?.casToken).toBeTruthy();

        // 同一个快照再扫（同一 CAS）→ 不重复调 accept / 授权
        const second = await supervisor.scan();
        expect(h.acceptCalls).toHaveLength(1);
        expect(h.authCalls).toHaveLength(1);
        expect(second.actions[0]?.state).toBe('skipped');
    });

    it('CAS 失配：发现后账本变了（重读结果不同）→ 不调 actions，记 cas-mismatch', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        h.settings.readonly = false;
        h.settings.autoAccept = true;
        let reads = 0;
        const reader: FlowLoopReaderPort = {
            listTaskIds: async () => ['task:t-001'],
            readTask: async () => {
                reads += 1;
                // 第 2 次读（自动挡重读）返回账本已变化的快照
                if (reads >= 2) {
                    return readySnapshot({
                        batches: [readyBatch({ updatedAt: 2_000 })],
                        activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 },
                    });
                }
                return staleReady();
            },
            readContext: async () => context(),
        };
        const supervisor = createFlowLoopSupervisor({
            reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: { allowAccept: async () => true },
        });
        const result = await supervisor.scan();
        expect(h.acceptCalls).toEqual([]);
        expect(result.actions[0]?.state).toBe('cas-mismatch');
    });

    it('授权拒绝 → unauthorized，不调 actions', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        h.settings.readonly = false;
        h.settings.autoAccept = true;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
            authorization: { allowAccept: async () => false },
        });
        const result = await supervisor.scan();
        expect(h.acceptCalls).toEqual([]);
        expect(result.actions[0]?.state).toBe('unauthorized');
    });

    it('缺授权端口 → 宁可不动作（unauthorized）', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        h.settings.readonly = false;
        h.settings.autoAccept = true;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            actions: h.actions,
        });
        const result = await supervisor.scan();
        expect(h.acceptCalls).toEqual([]);
        expect(result.actions[0]?.state).toBe('unauthorized');
    });

    it('动作返回 error → 记 error，冷却后可重试；动作抛错被收进 errors', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        h.settings.readonly = false;
        h.settings.autoAccept = true;
        let calls = 0;
        let clock = t0;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => clock,
            retryCooldownMs: 1000,
            actions: {
                accept: async (): Promise<FlowLoopAcceptOutcome> => {
                    calls += 1;
                    if (calls === 1) throw new Error('store 炸了');
                    return { state: 'accepted', closed: ['u1'] };
                },
            },
            authorization: { allowAccept: async () => true },
        });
        const first = await supervisor.scan();
        expect(first.actions[0]?.state).toBe('error');
        expect(first.errors[0]?.message).toContain('store 炸了');

        // 冷却期内不重试
        clock += 500;
        const second = await supervisor.scan();
        expect(calls).toBe(1);
        expect(second.actions[0]?.state).toBe('skipped');

        // 冷却后重试成功
        clock += 600;
        const third = await supervisor.scan();
        expect(calls).toBe(2);
        expect(third.actions[0]?.state).toBe('accepted');
    });
});

describe('flow-loop supervisor：事件驱动 + 定时兜底', () => {
    it('trigger 去抖合并：连续推 N 条事件只触发一次扫描', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            debounceMs: 10,
            actions: h.actions,
        });
        supervisor.trigger({ kind: 'event', taskId: 'task:t-001' });
        supervisor.trigger({ kind: 'event', taskId: 'task:t-001' });
        supervisor.trigger({ kind: 'ledger', taskId: 'task:t-001' });
        await sleep(40);
        expect(supervisor.status().scanCount).toBe(1);
        expect(supervisor.status().lastTrigger?.kind).toBe('event');
    });

    it('sources 订阅：事件源推 trigger → 扫描；stop() 退订并停定时器', async () => {
        const h = makeHarness({ snapshots: new Map([['task:t-001', staleReady()]]) });
        let emit: ((trigger: FlowLoopTrigger) => void) | undefined;
        let unsubscribed = false;
        const source: FlowLoopEventSourcePort = {
            onTrigger: (listener) => {
                emit = listener;
                return () => {
                    unsubscribed = true;
                };
            },
        };
        h.settings.scanIntervalMs = 15;
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
            debounceMs: 5,
            sources: [source],
            actions: h.actions,
        });
        supervisor.start();
        expect(supervisor.status().started).toBe(true);
        // 启动扫描（不等待去抖）
        await sleep(5);
        const afterStartup = supervisor.status().scanCount;
        expect(afterStartup).toBeGreaterThanOrEqual(1);

        emit?.({ kind: 'event', taskId: 'task:t-001' });
        await sleep(30);
        expect(supervisor.status().scanCount).toBeGreaterThan(afterStartup);

        // 定时兜底触发（scanIntervalMs=15）
        const beforeTimer = supervisor.status().scanCount;
        await sleep(60);
        expect(supervisor.status().scanCount).toBeGreaterThan(beforeTimer);

        supervisor.stop();
        expect(unsubscribed).toBe(true);
        expect(supervisor.status().started).toBe(false);
        const stoppedAt = supervisor.status().scanCount;
        await sleep(50);
        expect(supervisor.status().scanCount).toBe(stoppedAt);
    });

    it('读端口出错：单任务失败不影响其他任务；error 记进结果', async () => {
        const snaps = new Map<string, FlowLoopTaskSnapshot>([
            ['task:bad', staleReady()],
            [
                'task:good',
                taskSnapshot({
                    task: { id: 'task:good', title: '好任务', flowId: 'dev', approvalMode: null, closed: false },
                    activity: { lastItemAt: t0 - 5_000, lastLedgerAt: t0 - 5_000 },
                }),
            ],
        ]);
        const reader: FlowLoopReaderPort = {
            listTaskIds: async () => ['task:bad', 'task:good'],
            readTask: async (taskId) => {
                if (taskId === 'task:bad') throw new Error('库读不了');
                return snaps.get(taskId);
            },
            readContext: async () => context(),
        };
        const h = makeHarness();
        const supervisor = createFlowLoopSupervisor({
            reader,
            settings: () => h.settings,
            now: () => t0,
        });
        const result = await supervisor.scan();
        expect(result.errors[0]?.taskId).toBe('task:bad');
        expect(result.tasksScanned).toBe(1);
        expect(result.findings.some((item) => item.taskId === 'task:good')).toBe(true);
    });

    it('在办任务等子：stalled finding 带 awaiting-child（事件驱动的典型场景）', async () => {
        const h = makeHarness({
            snapshots: new Map([
                [
                    'task:t-001',
                    taskSnapshot({
                        delegations: [delegation({ status: 'active' })],
                        activity: { lastItemAt: t0 - 10_000, lastLedgerAt: t0 - 10_000 },
                    }),
                ],
            ]),
        });
        const supervisor = createFlowLoopSupervisor({
            reader: h.reader,
            settings: () => h.settings,
            now: () => t0,
        });
        const result = await supervisor.scan();
        const stalled = result.findings.find((item) => item.kind === 'stalled');
        expect(stalled?.blockedBy?.kind).toBe('awaiting-child');
    });
});
