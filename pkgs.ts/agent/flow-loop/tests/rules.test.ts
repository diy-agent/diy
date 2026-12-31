// rules.test.ts —— 纯判定（无 IO）：acceptEligibility / evaluateWork / acceptCasToken / recheckAccept。
import { describe, expect, it } from 'vitest';

import { flowView } from '@diy-agent/protocol';

import {
    acceptCasToken,
    acceptEligibility,
    closeEligibility,
    evaluateWork,
    findingFingerprint,
    findingKey,
    formatFindingText,
    recheckAccept,
    recheckClose,
    workCloseBlockers,
    type FlowLoopWorkSnapshot,
} from '../src/rules';
import { context, worker, readySnapshot, req, STALE, workSnapshot } from './fixtures';

const NOW = 10_000_000;

describe('flow-loop rules（Work 级）', () => {
    it('acceptEligibility：done 条目存在 + flow 走完 + auto 挡 → eligible', () => {
        const snapshot = readySnapshot();
        const view = flowView(context().catalog, 'dev', null);
        const eligibility = acceptEligibility({ snapshot, view, approvalMode: 'auto' });
        expect(eligibility).toEqual({ eligible: true, blockers: [] });
    });

    it('acceptEligibility：没有 done 条目 / flow 没走完 / human 挡 / 模板失效 → 挡住', () => {
        const openSnapshot = workSnapshot();
        const viewDev = flowView(context().catalog, 'dev', 'dev');
        expect(
            acceptEligibility({ snapshot: openSnapshot, view: viewDev, approvalMode: 'auto' }).blockers.join('|'),
        ).toContain('没有已标 done');
        const ready = readySnapshot();
        expect(acceptEligibility({ snapshot: ready, view: viewDev, approvalMode: 'auto' }).eligible).toBe(false);
        expect(
            acceptEligibility({
                snapshot: ready,
                view: flowView(context().catalog, 'dev', null),
                approvalMode: 'human',
            }).blockers,
        ).toContain('当前是「人参与」挡：验收归人');
        expect(
            acceptEligibility({
                snapshot: ready,
                view: flowView(context().catalog, 'dev', null),
                approvalMode: 'auto',
                templateMissing: true,
            }).eligible,
        ).toBe(false);
    });

    it('evaluateWork：模板失效 → template-missing', () => {
        const snapshot = workSnapshot({
            work: {
                id: 'task:t-001',
                title: '任务一',
                flowId: 'gone',
                flowCurrent: 'dev',
                approvalMode: null,
                closed: false,
            },
        });
        const findings = evaluateWork({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        expect(findings.some((item) => item.kind === 'template-missing')).toBe(true);
    });

    it('evaluateWork：flow 待评估 → assess-needed（不自动选阶段）', () => {
        const snapshot = workSnapshot({
            work: {
                id: 'task:t-001',
                title: '任务一',
                flowId: 'dev',
                flowCurrent: '__assess__',
                approvalMode: null,
                closed: false,
            },
        });
        const findings = evaluateWork({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        expect(findings.some((item) => item.kind === 'assess-needed')).toBe(true);
    });

    it('evaluateWork：有 done 待验收 → awaiting-accept（带 eligibility + casToken）', () => {
        const snapshot = readySnapshot();
        const findings = evaluateWork({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        const finding = findings.find((item) => item.kind === 'awaiting-accept');
        expect(finding).toBeDefined();
        expect(finding?.casToken).toBe(acceptCasToken(snapshot));
        expect(finding?.eligibility?.eligible).toBe(true);
    });

    it('evaluateWork：flow 没走完但 WorkItem 全 done → flow-incomplete', () => {
        const snapshot = workSnapshot({
            workItems: [req('u1', 'done')],
            activity: { lastItemAt: NOW - 10, lastLedgerAt: NOW - 10 },
        });
        const findings = evaluateWork({ snapshot, context: context(), now: NOW, staleAfterMs: STALE });
        expect(findings.some((item) => item.kind === 'flow-incomplete')).toBe(true);
        expect(findings.some((item) => item.kind === 'awaiting-accept')).toBe(true);
    });

    it('evaluateWork：停滞分类 —— 待答提问 / 等子 / 异常 / 无进展', () => {
        const staleOpen = (over: Partial<FlowLoopWorkSnapshot> = {}): FlowLoopWorkSnapshot =>
            workSnapshot({
                activity: { lastItemAt: 1_000, lastLedgerAt: 1_000, pendingAsks: 1 },
                ...over,
            });
        const ask = evaluateWork({
            snapshot: staleOpen(),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        });
        expect(ask.find((item) => item.kind === 'stalled')?.blockedBy?.kind).toBe('awaiting-human');

        // 执行者会话在跑/排队 = busy（Work 房间 activity 没动静也不报 stalled）
        const running = evaluateWork({
            snapshot: staleOpen({
                activity: { lastItemAt: 1_000, lastLedgerAt: 1_000 },
                worker: worker({ running: true }),
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        });
        expect(running.some((item) => item.kind === 'stalled')).toBe(false);

        const failed = evaluateWork({
            snapshot: staleOpen({
                activity: { lastItemAt: 1_000, lastLedgerAt: 1_000 },
                worker: worker({ broken: true, reviewState: 'not_requested' }),
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        });
        expect(failed.find((item) => item.kind === 'stalled')?.blockedBy?.kind).toBe('abnormal');

        // review_state=pending = 在办（等 owner / 人复核），不归 awaiting-child
        const pending = evaluateWork({
            snapshot: staleOpen({
                activity: { lastItemAt: 1_000, lastLedgerAt: 1_000 },
                worker: worker({ reviewState: 'pending' }),
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        });
        expect(pending.find((item) => item.kind === 'stalled')?.blockedBy?.kind).toBe('awaiting-human');

        // 派了 worker 但会话长期无动静、WorkItem 无进展 → 提示换执行者（owner / 人决断）
        const idleWorker = evaluateWork({
            snapshot: staleOpen({
                activity: { lastItemAt: 1_000, lastLedgerAt: 1_000 },
                worker: worker({ kind: 'worker', running: false, queued: 0, reviewState: 'not_requested' }),
            }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        });
        const idleStalled = idleWorker.find((item) => item.kind === 'stalled');
        expect(idleStalled?.blockedBy?.kind).toBe('no-progress');
        expect(idleStalled?.blockedBy?.reason).toContain('换执行者');

        const noProgress = evaluateWork({
            snapshot: staleOpen({ activity: { lastItemAt: 1_000, lastLedgerAt: 1_000 } }),
            context: context(),
            now: NOW,
            staleAfterMs: STALE,
        });
        expect(noProgress.find((item) => item.kind === 'stalled')?.blockedBy?.kind).toBe('no-progress');
    });

    it('evaluateWork：执行者会话 running/queued 并入 stalled 的 busy（Work 房间 activity 不动也不误报）', () => {
        const staleBase = (workerOver: Parameters<typeof worker>[0]): FlowLoopWorkSnapshot =>
            workSnapshot({
                activity: { lastItemAt: 1_000, lastLedgerAt: 1_000 },
                worker: worker(workerOver),
            });
        // 执行者会话在跑（running）→ busy，不报 stalled
        expect(
            evaluateWork({
                snapshot: staleBase({ running: true }),
                context: context(),
                now: NOW,
                staleAfterMs: STALE,
            }).some((item) => item.kind === 'stalled'),
        ).toBe(false);
        // 执行者会话排队（queued）→ busy，不报 stalled
        expect(
            evaluateWork({
                snapshot: staleBase({ queued: 2 }),
                context: context(),
                now: NOW,
                staleAfterMs: STALE,
            }).some((item) => item.kind === 'stalled'),
        ).toBe(false);
        // 执行者会话空闲且无进展 → 才报 stalled
        expect(
            evaluateWork({
                snapshot: staleBase({ running: false, queued: 0 }),
                context: context(),
                now: NOW,
                staleAfterMs: STALE,
            }).some((item) => item.kind === 'stalled'),
        ).toBe(true);
    });

    it('acceptCasToken 确定性：同状态同 token；WorkItem 状态 / flow 游标 / updatedAt 变了就变', () => {
        const base = readySnapshot();
        const token = acceptCasToken(base);
        expect(acceptCasToken(readySnapshot())).toBe(token);
        expect(acceptCasToken(readySnapshot({ workItems: [req('u1', 'open')] }))).not.toBe(token);
        expect(
            acceptCasToken(
                readySnapshot({
                    work: { ...base.work, flowCurrent: 'dev' },
                }),
            ),
        ).not.toBe(token);
        expect(acceptCasToken(readySnapshot({ workItems: [req('u1', 'done', 2_000)] }))).not.toBe(token);
    });

    it('recheckAccept：ok / cas-mismatch / already-closed / ineligible', () => {
        const snapshot = readySnapshot();
        const cas = acceptCasToken(snapshot);
        expect(recheckAccept({ snapshot, context: context(), expectedCas: cas })).toEqual({
            state: 'ok',
            casToken: cas,
        });
        const changed = readySnapshot({ workItems: [req('u1', 'done', 2_000)] });
        expect(recheckAccept({ snapshot: changed, context: context(), expectedCas: cas }).state).toBe('cas-mismatch');
        const noneDone = readySnapshot({ workItems: [req('u1', 'open')] });
        expect(
            recheckAccept({ snapshot: noneDone, context: context(), expectedCas: acceptCasToken(noneDone) }).state,
        ).toBe('already-closed');
        expect(
            recheckAccept({
                snapshot,
                context: context({ approvalMode: 'human' }),
                expectedCas: cas,
            }).state,
        ).toBe('ineligible');
    });

    it('work-complete：WorkItem 全 closed + flow 走完 + 无在办委派 → eligible（auto 挡）；有其他拦阻不出', () => {
        const closedAll = readySnapshot({ workItems: [req('u1', 'closed')] });
        const findings = evaluateWork({ snapshot: closedAll, context: context(), now: NOW, staleAfterMs: STALE });
        const hit = findings.find((item) => item.kind === 'work-complete');
        expect(hit?.eligibility?.eligible).toBe(true);
        expect(hit?.casToken).toBe(acceptCasToken(closedAll));

        // 还有 done / open 条目 → 结构拦阻，不出 work-complete
        const withDone = readySnapshot({ workItems: [req('u1', 'done')] });
        expect(
            evaluateWork({ snapshot: withDone, context: context(), now: NOW, staleAfterMs: STALE }).some(
                (item) => item.kind === 'work-complete',
            ),
        ).toBe(false);
        // 空 WorkItem 不自动归档
        expect(
            workCloseBlockers({
                snapshot: readySnapshot({ workItems: [] }),
                view: flowView(context().catalog, 'dev', null),
            }),
        ).toContain('没有 WorkItem（空 Work 不自动归档）');
        // flow 没走完 → 拦
        expect(
            workCloseBlockers({
                snapshot: closedAll,
                view: flowView(context().catalog, 'dev', 'dev'),
            }).join('|'),
        ).toContain('flow 还没走完');
        // 在办 = Work open 且（执行者会话 activity running/queued 或 review_state=pending）→ 拦
        for (const inProgress of [
            worker({ running: true }),
            worker({ queued: 2 }),
            worker({ reviewState: 'pending' }),
        ]) {
            expect(
                workCloseBlockers({
                    snapshot: readySnapshot({ workItems: [req('u1', 'closed')], worker: inProgress }),
                    view: flowView(context().catalog, 'dev', null),
                }).join('|'),
            ).toContain('在办执行者');
        }
        // 只是「派了 worker」（botId 非空）—— 会话没在跑、也没交审 → 不算在办，不挡 work-complete
        const idleAssigned = readySnapshot({
            workItems: [req('u1', 'closed')],
            worker: worker({ running: false, queued: 0, reviewState: 'not_requested' }),
        });
        const view = flowView(context().catalog, 'dev', null);
        expect(workCloseBlockers({ snapshot: idleAssigned, view })).toEqual([]);
        const idleFindings = evaluateWork({ snapshot: idleAssigned, context: context(), now: NOW, staleAfterMs: STALE });
        expect(idleFindings.find((item) => item.kind === 'work-complete')?.eligibility?.eligible).toBe(true);
        // human 挡：eligible=false，但仍可通知（结构上完成）
        const human = closeEligibility({
            snapshot: closedAll,
            view: flowView(context().catalog, 'dev', null),
            approvalMode: 'human',
        });
        expect(human.eligible).toBe(false);
        expect(human.blockers).toContain('当前是「人参与」挡：验收 / 归档归人');
    });

    it('recheckClose：ok / already-closed（Work 已关）/ cas-mismatch / ineligible', () => {
        const closedAll = readySnapshot({ workItems: [req('u1', 'closed')] });
        const cas = acceptCasToken(closedAll);
        expect(recheckClose({ snapshot: closedAll, context: context(), expectedCas: cas })).toEqual({
            state: 'ok',
            casToken: cas,
        });
        expect(
            recheckClose({
                snapshot: readySnapshot({
                    work: { ...readySnapshot().work, closed: true },
                    workItems: [req('u1', 'closed')],
                }),
                context: context(),
                expectedCas: cas,
            }).state,
        ).toBe('already-closed');
        const changed = readySnapshot({ workItems: [req('u1', 'closed', 2_000)] });
        expect(recheckClose({ snapshot: changed, context: context(), expectedCas: cas }).state).toBe('cas-mismatch');
        expect(
            recheckClose({ snapshot: closedAll, context: context({ approvalMode: 'human' }), expectedCas: cas }).state,
        ).toBe('ineligible');
    });

    it('findingKey / findingFingerprint / formatFindingText', () => {
        const finding = {
            kind: 'assess-needed' as const,
            severity: 'warn' as const,
            workId: 'task:t-001',
            workTitle: '任务一',
            message: '待评估',
        };
        expect(findingKey(finding)).toBe('task:t-001:assess-needed');
        expect(findingFingerprint(finding)).toBe('assess-needed##');
        expect(formatFindingText(finding)).toBe('【flow-loop】待评估');
    });
});
