// rules.test.ts —— flow-loop 纯判定：模板失效 / 待评估 / flow 没走完 / 遗留未收批 /
// 自动挡资格 / 停滞 + blockedBy 四分类 / CAS 指纹 / 重读复核 / 配置归一。
import { batchFlowView } from '@diy-agent/protocol';
import { describe, expect, it } from 'vitest';

import {
    acceptEligibility,
    batchCasToken,
    DEFAULT_FLOW_LOOP_SETTINGS,
    evaluateTask,
    findingFingerprint,
    findingKey,
    formatFindingText,
    normalizeFlowLoopSettings,
    recheckAccept,
} from '../src/rules';
import {
    batch,
    context,
    delegation,
    readyBatch,
    readySnapshot,
    req,
    STALE,
    taskSnapshot,
} from './fixtures';

const NOW = 1_000_000_000;

describe('flow-loop 规则：待评估 / 模板失效 / 未收批（只报告，不替执行者决定）', () => {
    it('模板失效：任务绑定的 flow 不在目录里 → template-missing', () => {
        const snapshot = taskSnapshot({
            task: { id: 'task:t-1', title: '任务', flowId: 'ghost', approvalMode: null, closed: false },
            activity: { lastItemAt: NOW - 1000, lastLedgerAt: NOW - 1000 },
        });
        const findings = evaluateTask({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        const missing = findings.filter((item) => item.kind === 'template-missing');
        expect(missing).toHaveLength(1);
        expect(missing[0]?.message).toContain('ghost');
        // 没有任何「自动选阶段 / 自动推进」类 finding
        expect(findings.map((item) => item.kind)).not.toContain('advance');
        expect(findings.map((item) => item.kind)).not.toContain('assess');
    });

    it('模板失效 + 批看似达标 → 自动挡资格被挡（先修模板再收批），重读复核也不通过', () => {
        const snapshot = taskSnapshot({
            task: { id: 'task:t-1', title: '任务', flowId: 'ghost', approvalMode: null, closed: false },
            batches: [readyBatch()],
            requirements: [req('u1', 'done')],
            activity: { lastItemAt: NOW - 1000, lastLedgerAt: NOW - 1000 },
        });
        const findings = evaluateTask({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        const ready = findings.find((item) => item.kind === 'awaiting-accept');
        expect(ready?.eligibility?.eligible).toBe(false);
        expect(ready?.eligibility?.blockers.join()).toContain('模板失效');
        const cas = batchCasToken(snapshot.batches[0]!, snapshot.requirements);
        const recheck = recheckAccept({ snapshot, context: context(), batchId: 'b1', expectedCas: cas });
        expect(recheck.state).toBe('ineligible');
    });

    it('待评估：批在 __assess__ → assess-needed（不自动选阶段）', () => {
        const snapshot = taskSnapshot({
            batches: [batch({ flow: { current: '__assess__' } })],
            requirements: [req('u1', 'done')],
            activity: { lastItemAt: NOW - 1000, lastLedgerAt: NOW - 1000 },
        });
        const findings = evaluateTask({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        const assess = findings.filter((item) => item.kind === 'assess-needed');
        expect(assess).toHaveLength(1);
        expect(assess[0]?.message).toContain('不自动选阶段');
        // 待评估的批不算「遗留未收批」（flow 闸没走完）
        expect(findings.some((item) => item.kind === 'awaiting-accept')).toBe(false);
    });

    it('flow 没走完但需求已全 done → flow-incomplete（不自动推进 / 跳过）', () => {
        const snapshot = taskSnapshot({
            batches: [batch({ flow: { current: 'verify' } })],
            requirements: [req('u1', 'done')],
            activity: { lastItemAt: NOW - 1000, lastLedgerAt: NOW - 1000 },
        });
        const findings = evaluateTask({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        const incomplete = findings.filter((item) => item.kind === 'flow-incomplete');
        expect(incomplete).toHaveLength(1);
        expect(incomplete[0]?.message).toContain('自审');
        expect(incomplete[0]?.message).toContain('不自动推进');
    });

    it('遗留未收批：已达收批条件但没收 → awaiting-accept（带资格与 CAS 指纹）', () => {
        const snapshot = readySnapshot({ activity: { lastItemAt: NOW - 1000, lastLedgerAt: NOW - 1000 } });
        const findings = evaluateTask({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        const ready = findings.filter((item) => item.kind === 'awaiting-accept');
        expect(ready).toHaveLength(1);
        expect(ready[0]?.eligibility?.eligible).toBe(true);
        expect(ready[0]?.casToken).toBeTruthy();
        // 已可达收批条件 → 不算停滞
        expect(findings.some((item) => item.kind === 'stalled')).toBe(false);
    });

    it('人参与挡：awaiting-accept 照报（通知人验收），但自动挡资格被挡', () => {
        const snapshot = readySnapshot({
            task: { id: 'task:t-1', title: '任务', flowId: 'dev', approvalMode: null, closed: false },
            activity: { lastItemAt: NOW - 1000, lastLedgerAt: NOW - 1000 },
        });
        const findings = evaluateTask({
            snapshot,
            context: context({ approvalMode: 'human' }),
            now: NOW,
            staleAfterMs: STALE,
        });
        const ready = findings.find((item) => item.kind === 'awaiting-accept');
        expect(ready?.eligibility?.eligible).toBe(false);
        expect(ready?.eligibility?.blockers.join()).toContain('人参与');
    });

    it('已关闭任务不监督', () => {
        const snapshot = readySnapshot({
            task: { id: 'task:t-1', title: '任务', flowId: 'dev', approvalMode: null, closed: true },
        });
        expect(evaluateTask({ snapshot, context: context(), now: NOW, staleAfterMs: STALE })).toEqual([]);
    });
});

describe('acceptEligibility：收批资格（纯判据）', () => {
    it('全过 → eligible；缺任何一条 → 带人话 blocker', () => {
        const snapshot = readySnapshot();
        const ready = evaluateTask({
            snapshot,
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'awaiting-accept');
        expect(ready?.eligibility).toEqual({ eligible: true, blockers: [] });

        // 手工构造 view 走 acceptEligibility：用 protocol 的 batchFlowView
        const openReq = batch({ requirements: ['u1', 'u2'] });
        const blockedOpen = acceptEligibility({
            batch: openReq,
            view: batchFlowView(context().catalog, 'dev', { current: null }),
            requirements: [req('u1', 'done'), req('u2', 'open')],
            approvalMode: 'auto',
        });
        expect(blockedOpen.eligible).toBe(false);
        expect(blockedOpen.blockers.join()).toContain('需求没标 done');

        const pendingNote = acceptEligibility({
            batch: batch({
                notes: [{ id: 'n1', text: '改一下', state: 'todo' }],
                flow: { current: null },
            }),
            view: batchFlowView(context().catalog, 'dev', { current: null }),
            requirements: [req('u1', 'done')],
            approvalMode: 'auto',
        });
        expect(pendingNote.eligible).toBe(false);
        expect(pendingNote.blockers.join()).toContain('修改要求没收掉');

        const flowBlocked = acceptEligibility({
            batch: batch({ flow: { current: 'verify' } }),
            view: batchFlowView(context().catalog, 'dev', { current: 'verify' }),
            requirements: [req('u1', 'done')],
            approvalMode: 'auto',
        });
        expect(flowBlocked.eligible).toBe(false);
        expect(flowBlocked.blockers.join()).toContain('flow 还没走完');

        const human = acceptEligibility({
            batch: batch({ flow: { current: null } }),
            view: batchFlowView(context().catalog, 'dev', { current: null }),
            requirements: [req('u1', 'done')],
            approvalMode: 'human',
        });
        expect(human.blockers.join()).toContain('人参与');

        const closed = acceptEligibility({
            batch: batch({ flow: { current: null }, closedAt: 123 }),
            view: batchFlowView(context().catalog, 'dev', { current: null }),
            requirements: [req('u1', 'done')],
            approvalMode: 'auto',
        });
        expect(closed.blockers.join()).toContain('已关闭');

        const empty = acceptEligibility({
            batch: batch({ flow: { current: null }, requirements: [] }),
            view: batchFlowView(context().catalog, 'dev', { current: null }),
            requirements: [],
            approvalMode: 'auto',
        });
        expect(empty.blockers.join()).toContain('没有需求');
    });
});

describe('停滞检测 + blockedBy（等人 / 等子 / 异常 / 无进展）', () => {
    const staleAt = (): number => NOW - STALE - 60_000;

    it('无信号且超过阈值 → stalled + no-progress；没超过阈值不报', () => {
        const snapshot = taskSnapshot({ activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt() } });
        const findings = evaluateTask({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        const stalled = findings.find((item) => item.kind === 'stalled');
        expect(stalled?.blockedBy?.kind).toBe('no-progress');

        const fresh = evaluateTask({
            snapshot: taskSnapshot({ activity: { lastItemAt: NOW - 1000, lastLedgerAt: NOW - 1000 } }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        });
        expect(fresh.some((item) => item.kind === 'stalled')).toBe(false);
    });

    it('有轮在跑 / 有排队投递 → 不算停滞', () => {
        for (const activity of [{ running: true }, { queued: 2 }]) {
            const snapshot = taskSnapshot({
                activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt(), ...activity },
            });
            const findings = evaluateTask({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
            expect(findings.some((item) => item.kind === 'stalled')).toBe(false);
        }
    });

    it('等人：待答提问 / 等人复查的修改要求 / 循环 handoff / 人参与挡流程等人', () => {
        const ask = evaluateTask({
            snapshot: taskSnapshot({ activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt(), pendingAsks: 1 } }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'stalled');
        expect(ask?.blockedBy?.kind).toBe('awaiting-human');
        expect(ask?.blockedBy?.reason).toContain('提问');

        const noteCheck = evaluateTask({
            snapshot: taskSnapshot({
                batches: [batch({ notes: [{ id: 'n1', text: 'x', state: 'check' }] })],
                activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt() },
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'stalled');
        expect(noteCheck?.blockedBy?.kind).toBe('awaiting-human');
        expect(noteCheck?.blockedBy?.reason).toContain('复查');

        const handoff = evaluateTask({
            snapshot: taskSnapshot({
                activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt() },
                lastLoopEnd: { at: NOW - STALE - 30_000, outcome: 'handoff' },
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'stalled');
        expect(handoff?.blockedBy?.kind).toBe('awaiting-human');
        expect(handoff?.blockedBy?.reason).toContain('handoff');

        const humanFlow = evaluateTask({
            snapshot: taskSnapshot({
                batches: [batch({ flow: { current: 'verify' } })],
                requirements: [req('u1', 'done')],
                activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt() },
            }),
            context: context({ approvalMode: 'human' }),
            now: NOW,
            staleAfterMs: STALE,
        });
        // 需求 done + flow 没走完 + 人参与挡 → 走 flow-incomplete + stalled(awaiting-human)
        const stalled = humanFlow.find((item) => item.kind === 'stalled');
        expect(stalled?.blockedBy?.kind).toBe('awaiting-human');
    });

    it('异常：循环停在 blocked / exited，或委派子任务失败 / 停止', () => {
        const blocked = evaluateTask({
            snapshot: taskSnapshot({
                activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt() },
                lastLoopEnd: { at: NOW - STALE - 30_000, outcome: 'blocked', reason: '没有进展' },
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'stalled');
        expect(blocked?.blockedBy?.kind).toBe('abnormal');
        expect(blocked?.blockedBy?.reason).toContain('blocked');

        const exited = evaluateTask({
            snapshot: taskSnapshot({
                activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt() },
                lastLoopEnd: { at: NOW - STALE - 30_000, outcome: 'exited' },
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'stalled');
        expect(exited?.blockedBy?.kind).toBe('abnormal');

        const failedChild = evaluateTask({
            snapshot: taskSnapshot({
                delegations: [delegation({ status: 'failed' })],
                activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt() },
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'stalled');
        expect(failedChild?.blockedBy?.kind).toBe('abnormal');
        expect(failedChild?.blockedBy?.reason).toContain('委派');
    });

    it('等子：有在办委派（active / creating）', () => {
        for (const status of ['active', 'creating']) {
            const stalled = evaluateTask({
                snapshot: taskSnapshot({
                    delegations: [delegation({ status })],
                    activity: { lastItemAt: staleAt(), lastLedgerAt: staleAt() },
                }),
                context: context(),
                now: NOW,
                staleAfterMs: STALE,
            }).find((item) => item.kind === 'stalled');
            expect(stalled?.blockedBy?.kind).toBe('awaiting-child');
            expect(stalled?.blockedBy?.reason).toContain('子任务');
        }
    });
});

describe('CAS 指纹 / 去重键 / 重读复核 / 配置', () => {
    it('batchCasToken 确定性：同状态同 token；需求状态 / flow / 修改要求 / updatedAt 变了就变', () => {
        const b = readyBatch();
        const reqs = [req('u1', 'done')];
        const base = batchCasToken(b, reqs);
        expect(batchCasToken(b, reqs)).toBe(base);
        expect(batchCasToken(b, [req('u1', 'open')])).not.toBe(base);
        expect(batchCasToken({ ...b, flow: { current: 'dev' } }, reqs)).not.toBe(base);
        expect(batchCasToken({ ...b, notes: [{ id: 'n1', text: 'x', state: 'todo' }] }, reqs)).not.toBe(base);
        expect(batchCasToken({ ...b, updatedAt: b.updatedAt + 1 }, reqs)).not.toBe(base);
    });

    it('findingKey 稳定；指纹随 blockedBy / 资格变化；通知文案带【flow-loop】前缀', () => {
        const snapshot = readySnapshot({ activity: { lastItemAt: NOW - 1000, lastLedgerAt: NOW - 1000 } });
        const finding = evaluateTask({
            snapshot,
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'awaiting-accept')!;
        expect(findingKey(finding)).toBe('task:t-001:b1:awaiting-accept');
        expect(findingFingerprint(finding)).toBe(findingFingerprint(finding));
        expect(formatFindingText(finding).startsWith('【flow-loop】')).toBe(true);

        const stalledA = evaluateTask({
            snapshot: taskSnapshot({
                delegations: [delegation({ status: 'active' })],
                activity: { lastItemAt: NOW - STALE - 5000, lastLedgerAt: NOW - STALE - 5000 },
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'stalled')!;
        const stalledB = evaluateTask({
            snapshot: taskSnapshot({
                activity: { lastItemAt: NOW - STALE - 5000, lastLedgerAt: NOW - STALE - 5000 },
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        }).find((item) => item.kind === 'stalled')!;
        expect(findingKey(stalledA)).toBe(findingKey(stalledB));
        expect(findingFingerprint(stalledA)).not.toBe(findingFingerprint(stalledB));
    });

    it('recheckAccept：同 CAS 且资格过 → ok；CAS 变了 → cas-mismatch；已关 → already-closed；人参与 → ineligible', () => {
        const snapshot = readySnapshot();
        const cas = batchCasToken(snapshot.batches[0]!, snapshot.requirements);
        expect(
            recheckAccept({ snapshot, context: context(), batchId: 'b1', expectedCas: cas }) as unknown,
        ).toEqual({ state: 'ok', casToken: cas });

        const changed = readySnapshot({ batches: [readyBatch({ updatedAt: 2000 })] });
        expect(
            recheckAccept({ snapshot: changed, context: context(), batchId: 'b1', expectedCas: cas }).state,
        ).toBe('cas-mismatch');

        const closed = readySnapshot({ batches: [readyBatch({ closedAt: 999 })] });
        expect(
            recheckAccept({ snapshot: closed, context: context(), batchId: 'b1', expectedCas: cas }).state,
        ).toBe('already-closed');

        expect(
            recheckAccept({ snapshot, context: context(), batchId: 'nope', expectedCas: cas }).state,
        ).toBe('not-found');

        const human = recheckAccept({
            snapshot,
            context: context({ approvalMode: 'human' }),
            batchId: 'b1',
            expectedCas: cas,
        });
        expect(human.state).toBe('ineligible');
    });

    it('配置归一：缺省只读 + 自动挡关；坏输入回缺省', () => {
        expect(DEFAULT_FLOW_LOOP_SETTINGS.readonly).toBe(true);
        expect(DEFAULT_FLOW_LOOP_SETTINGS.autoAccept).toBe(false);
        expect(normalizeFlowLoopSettings(undefined)).toEqual({ ...DEFAULT_FLOW_LOOP_SETTINGS });
        expect(normalizeFlowLoopSettings('nope')).toEqual({ ...DEFAULT_FLOW_LOOP_SETTINGS });
        expect(normalizeFlowLoopSettings({ readonly: false, autoAccept: true, staleAfterMs: -1 })).toMatchObject({
            readonly: false,
            autoAccept: true,
            staleAfterMs: DEFAULT_FLOW_LOOP_SETTINGS.staleAfterMs,
            notify: true,
        });
        expect(normalizeFlowLoopSettings({ scanIntervalMs: 0 }).scanIntervalMs).toBe(0);
    });
});
