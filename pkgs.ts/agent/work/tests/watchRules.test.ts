// watchRules.test.ts —— Work 面巡检规则（纯函数）：停滞 / 待人验收 / 自动验收资格 / 重读复核。
import { describe, expect, it } from 'vitest';

import { flowView, type FlowCatalog } from '@diy-agent/protocol';
import type { WatchRuleContext } from '@diy-agent/watch';

import {
    acceptCasToken,
    acceptEligibility,
    recheckAccept,
    workAwaitingAcceptRule,
    workCompleteRule,
    workStalledRule,
    workWatchRules,
    type WorkWatchActivity,
    type WorkWatchItem,
    type WorkWatchSnapshot,
    type WorkWatchWork,
    type WorkWatchWorker,
} from '../src/index';

/** 测试用开发流目录（默认目录 2027-01-02 起只剩「普通工作」；这套用例仍按 5 步 dev 流写） */
const catalog: FlowCatalog = {
    specs: [{ id: 'default', name: '默认规范', builtin: true, flows: ['dev'] }],
    flows: [
        {
            id: 'dev',
            name: 'WorkItem开发',
            builtin: true,
            steps: [
                { id: 'dev', title: '开发' },
                { id: 'verify', title: '自审' },
                { id: 'review', title: 'review' },
                { id: 'pr', title: 'PR' },
                { id: 'merge', title: '合入' },
            ],
        },
    ],
};

const NOW = 10_000_000;
const STALE = 30 * 60 * 1000;
const ctx: WatchRuleContext = { now: NOW, watcher: 'work', everyMs: 60_000, sinceLastScanMs: 60_000 };

const item = (id: string, status: WorkWatchItem['status'] = 'done', updatedAt = 1_000): WorkWatchItem => ({
    id,
    number: 1,
    workitem: `WorkItem ${id}`,
    status,
    updatedAt,
});

const worker = (over: Partial<WorkWatchWorker> = {}): WorkWatchWorker => ({
    botId: 'worker-1',
    kind: 'worker',
    sessionId: 'sess-1',
    reviewState: 'not_requested',
    running: false,
    queued: 0,
    updatedAt: 1_000,
    ...over,
});

const work = (over: Partial<WorkWatchWork> = {}): WorkWatchWork => ({
    id: 'task:t-001',
    number: 220,
    title: '任务一',
    flowId: 'dev',
    flowCurrent: 'dev',
    approvalMode: null,
    closed: false,
    workItems: [item('u1', 'open')],
    worker: null,
    activity: { lastItemAt: 900_000, lastLedgerAt: 900_000 },
    ...over,
});

const snapshot = (works: WorkWatchWork[], over: Partial<WorkWatchSnapshot> = {}): WorkWatchSnapshot => ({
    catalog,
    approvalMode: 'auto',
    works,
    ...over,
});

/** 推进到「有 done 待验收」：flow 走完 + WorkItem done */
const readyWork = (over: Partial<WorkWatchWork> = {}): WorkWatchWork =>
    work({ flowCurrent: null, workItems: [item('u1', 'done')], ...over });

describe('workStalledRule（Work 停滞 + blockedBy 分类）', () => {
    const rule = workStalledRule({ staleAfterMs: STALE });

    it('久无进展 → work-stalled，带 blockedBy', () => {
        const stale = work({ activity: { lastItemAt: NOW - 2 * STALE, lastLedgerAt: NOW - 2 * STALE } });
        const findings = rule.check(snapshot([stale]), ctx);
        expect(findings).toHaveLength(1);
        expect(findings[0]?.kind).toBe('work-stalled');
        expect(findings[0]?.key).toBe('task:t-001:work-stalled');
        expect(findings[0]?.evidence?.['blockedBy']).toMatchObject({ kind: 'no-progress' });
    });

    it('有待答提问的 Work 不报停滞（交给 ask_pending，同一根因不重复，Work #347 u1）', () => {
        const staleAt: WorkWatchActivity = { lastItemAt: NOW - 2 * STALE, lastLedgerAt: NOW - 2 * STALE };
        expect(rule.check(snapshot([work({ activity: { ...staleAt, pendingAsks: 1 } })]), ctx)).toEqual([]);
    });

    it('blockedBy 分类：等人（待审评审）/ 异常（worker broken）/ 无进展', () => {
        const staleAt: WorkWatchActivity = { lastItemAt: NOW - 2 * STALE, lastLedgerAt: NOW - 2 * STALE };

        const pendingReview = rule.check(
            snapshot([work({ worker: worker({ reviewState: 'pending' }), activity: staleAt })]),
            ctx,
        );
        expect(pendingReview[0]?.evidence?.['blockedBy']).toMatchObject({ kind: 'awaiting-human' });

        const abnormal = rule.check(snapshot([work({ worker: worker({ broken: true }), activity: staleAt })]), ctx);
        expect(abnormal[0]?.evidence?.['blockedBy']).toMatchObject({ kind: 'abnormal' });

        const idleWorker = rule.check(snapshot([work({ worker: worker(), activity: staleAt })]), ctx);
        expect(idleWorker[0]?.evidence?.['blockedBy']).toMatchObject({ kind: 'no-progress' });
    });

    it('执行者会话 running/queued = busy → 不报停滞；已归档 Work 不报', () => {
        const staleAt: WorkWatchActivity = { lastItemAt: NOW - 2 * STALE, lastLedgerAt: NOW - 2 * STALE };
        expect(rule.check(snapshot([work({ worker: worker({ running: true }), activity: staleAt })]), ctx)).toEqual([]);
        expect(rule.check(snapshot([work({ closed: true, activity: staleAt })]), ctx)).toEqual([]);
        // 未到阈值不报
        expect(rule.check(snapshot([work({ activity: { lastItemAt: NOW - 1000, lastLedgerAt: NOW - 1000 } })]), ctx)).toEqual(
            [],
        );
    });

    it('有 done 待验收的 Work 不报停滞（交给 awaiting-accept 统一出，同 Work 只一条）', () => {
        const staleReady = readyWork({
            activity: { lastItemAt: NOW - 2 * STALE, lastLedgerAt: NOW - 2 * STALE },
            workItems: [item('u1', 'done'), item('u2', 'open')],
        });
        expect(rule.check(snapshot([staleReady]), ctx)).toEqual([]);
    });

    it('finding 带序号与人话（Work #220）', () => {
        const stale = work({ activity: { lastItemAt: NOW - 2 * STALE, lastLedgerAt: NOW - 2 * STALE } });
        const findings = rule.check(snapshot([stale]), ctx);
        expect(findings[0]?.text).toContain('#220');
        expect(findings[0]?.evidence?.['workNumber']).toBe(220);
        expect(findings[0]?.evidence?.['workTitle']).toBe('任务一');
    });
});

describe('workAwaitingAcceptRule（待人验收 + 自动验收资格）', () => {
    const rule = workAwaitingAcceptRule();

    it('有 done 待验收 + auto 挡 → eligible + casToken', () => {
        const ready = readyWork();
        const findings = rule.check(snapshot([ready]), ctx);
        expect(findings).toHaveLength(1);
        expect(findings[0]?.kind).toBe('awaiting-accept');
        expect(findings[0]?.evidence?.['eligibility']).toEqual({ eligible: true, blockers: [] });
        expect(findings[0]?.evidence?.['casToken']).toBe(acceptCasToken(ready));
    });

    it('人参与挡 / 模板失效 → eligible=false 带 blockers', () => {
        const human = rule.check(snapshot([readyWork()], { approvalMode: 'human' }), ctx);
        expect(human[0]?.evidence?.['eligibility']).toMatchObject({ eligible: false });
        expect((human[0]?.evidence?.['eligibility'] as { blockers: string[] }).blockers).toContain(
            '当前是「人参与」挡：验收归人',
        );

        const missing = rule.check(snapshot([readyWork({ flowId: 'gone' })]), ctx);
        expect(missing[0]?.evidence?.['eligibility']).toMatchObject({ eligible: false });
    });

    it('没有 done 的 WorkItem 不报', () => {
        expect(rule.check(snapshot([work()]), ctx)).toEqual([]);
    });

    it('evidence 带 Work 序号 / done WorkItem chip 数据 / 停滞时长（同 Work 合并后的展示信息）', () => {
        const staleReady = readyWork({
            activity: { lastItemAt: NOW - 2 * STALE, lastLedgerAt: NOW - 2 * STALE, pendingAsks: 2 },
        });
        const findings = workAwaitingAcceptRule({ staleAfterMs: STALE }).check(snapshot([staleReady]), ctx);
        expect(findings).toHaveLength(1);
        expect(findings[0]?.text).toContain('#220');
        expect(findings[0]?.evidence).toMatchObject({
            workNumber: 220,
            workTitle: '任务一',
            doneCount: 1,
            pendingAsks: 2,
            staleAfterMs: STALE,
        });
        expect(findings[0]?.evidence?.['idleMs']).toBeGreaterThanOrEqual(2 * STALE);
        expect(findings[0]?.evidence?.['doneItems']).toEqual([{ id: 'u1', number: 1, title: 'WorkItem u1' }]);
    });
});

describe('workCompleteRule（自动验收 / 归档资格）', () => {
    const rule = workCompleteRule();

    it('WorkItem 全 closed + flow 走完 + 无在办执行者 → eligible', () => {
        const done = work({ flowCurrent: null, workItems: [item('u1', 'closed')] });
        const findings = rule.check(snapshot([done]), ctx);
        expect(findings).toHaveLength(1);
        expect(findings[0]?.kind).toBe('work-complete');
        expect(findings[0]?.evidence?.['eligibility']).toEqual({ eligible: true, blockers: [] });
    });

    it('人参与挡 → 结构上可归档但 eligible=false；还有 open 条目不报', () => {
        const done = work({ flowCurrent: null, workItems: [item('u1', 'closed')] });
        const human = rule.check(snapshot([done], { approvalMode: 'human' }), ctx);
        expect(human[0]?.evidence?.['eligibility']).toMatchObject({ eligible: false });
        expect(rule.check(snapshot([work({ workItems: [item('u1', 'open')] })]), ctx)).toEqual([]);
        // 空 Work 不归档
        expect(rule.check(snapshot([work({ workItems: [] })]), ctx)).toEqual([]);
    });
});

describe('recheckAccept / acceptEligibility（动作前重读复核）', () => {
    it('CAS 一致 + 资格过 → ok；CAS 变化 → cas-mismatch；done 没了 → already-closed', () => {
        const ready = readyWork();
        const context = { catalog, approvalMode: 'auto' as const };
        const cas = acceptCasToken(ready);
        expect(recheckAccept({ work: ready, context, expectedCas: cas })).toEqual({ state: 'ok', casToken: cas });
        expect(recheckAccept({ work: ready, context, expectedCas: 'old-cas' })).toMatchObject({
            state: 'cas-mismatch',
        });

        const closed = readyWork({ workItems: [item('u1', 'closed')] });
        expect(recheckAccept({ work: closed, context, expectedCas: acceptCasToken(closed) })).toEqual({
            state: 'already-closed',
        });

        const human = acceptEligibility({
            work: ready,
            view: flowView(catalog, 'dev', null),
            approvalMode: 'human',
        });
        expect(human.eligible).toBe(false);
    });

    it('还有 open WorkItem → eligible=false 且 blocker 写明条数（Work #345：与 works.accept 前置同口径）', () => {
        const withOpen = readyWork({ workItems: [item('u1', 'done'), item('u2', 'open'), item('u3', 'open')] });
        const elig = acceptEligibility({
            work: withOpen,
            view: flowView(catalog, 'dev', null),
            approvalMode: 'auto',
        });
        expect(elig.eligible).toBe(false);
        expect(elig.blockers).toContain('还有 2 条 WorkItem 是 open（未标 done）：不能验收 Work');
        // done 全（没有 open）→ 仍 eligible
        const allDone = acceptEligibility({
            work: readyWork({ workItems: [item('u1', 'done'), item('u2', 'done')] }),
            view: flowView(catalog, 'dev', null),
            approvalMode: 'auto',
        });
        expect(allDone).toEqual({ eligible: true, blockers: [] });
    });

    it('acceptCasToken 稳定排序（与 WorkItem 顺序无关）', () => {
        const a = work({ workItems: [item('u1', 'done'), item('u2', 'done')] });
        const b = work({ workItems: [item('u2', 'done'), item('u1', 'done')] });
        expect(acceptCasToken(a)).toBe(acceptCasToken(b));
    });
});

describe('workWatchRules', () => {
    it('三条规则一起装（停滞 → 待人验收 → 自动验收）', () => {
        const rules = workWatchRules({ staleAfterMs: STALE });
        expect(rules.map((rule) => rule.kind)).toEqual(['work-stalled', 'awaiting-accept', 'work-complete']);
    });
});
