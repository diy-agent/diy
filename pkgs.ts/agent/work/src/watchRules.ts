// watchRules.ts —— Work 面巡检规则（@diy-agent/watch 的规则）：Work 停滞 / 待人验收 / 自动验收资格。
//
// 口径（Work #338 u3）：
//   · 从 flow-loop 的纯快照规则（evaluateWork / acceptEligibility / closeEligibility /
//     recheckAccept / recheckClose）**搬进 work** —— flow-loop 保持暂停使用，不复活、不改名。
//   · 规则吃纯快照（WorkWatchSnapshot：flow 目录 + 全局审批挡默认 + 每个 Work 的工位快照），
//     不读盘、不认识房间 / SQL / BotRuntime；写动作（验收 / 归档 / 打回）由组合根做。
//   · 规则只报告 + 给出资格（eligibility / casToken），**不**自动 advance / skip / reject / assess。

import { effectiveApprovalMode, flowById, flowGateError, flowView } from '@diy-agent/protocol';
import type { ApprovalMode, FlowCatalog, FlowView } from '@diy-agent/protocol';
import type { Finding, WatchRule } from '@diy-agent/watch';

// ─── 快照形状（组合根按它拼；纯数据，无类实例）────────────────────────

export interface WorkWatchItem {
    id: string;
    /** 任务内编号（`#3`；通知里 chip 显示用，Work #344） */
    number: number;
    workitem: string;
    status: 'open' | 'done' | 'closed';
    updatedAt: number;
}

/** 执行者快照（executor = worker_bot_id ?? owner_bot_id；状态派生，不看生命周期列） */
export interface WorkWatchWorker {
    botId: string | null;
    kind: 'worker' | 'owner';
    sessionId: string | null;
    /** 评审态（not_requested / pending / approved / rejected / merged / abandoned） */
    reviewState: string;
    running?: boolean;
    queued?: number;
    /** 上一轮要人管（失败 / 截断 / 超时…） */
    broken?: boolean;
    updatedAt: number;
}

export interface WorkWatchActivity {
    lastItemAt?: number;
    running?: boolean;
    queued?: number;
    pendingAsks?: number;
    lastLedgerAt?: number;
}

export interface WorkWatchWork {
    id: string;
    /** Work 序号（侧栏 `#220`；通知里 chip 显示用，Work #344） */
    number: number;
    title: string;
    flowId: string | null;
    /** flow 游标（`work_works.flow_current`）：阶段 id | '__assess__' | null */
    flowCurrent: string | null;
    approvalMode: ApprovalMode | null;
    closed: boolean;
    workItems: readonly WorkWatchItem[];
    worker: WorkWatchWorker | null;
    activity: WorkWatchActivity;
}

/** 一次扫描的快照：flow 目录 + 全局审批挡默认 + 全量（未关的）Work 快照 */
export interface WorkWatchSnapshot {
    catalog: FlowCatalog;
    /** 全局审批挡默认（Work 级覆写优先） */
    approvalMode: ApprovalMode;
    works: readonly WorkWatchWork[];
}

// ─── 纯判据（与 flow-loop rules 同口径，搬进 work）────────────────────

/** 「在办」判据：执行者会话 activity running/queued 或 review_state=pending */
export const isOpenWorker = (
    worker: Pick<WorkWatchWorker, 'reviewState' | 'running' | 'queued'>,
): boolean => worker.running === true || (worker.queued ?? 0) > 0 || worker.reviewState === 'pending';

export const isWorkInProgress = (input: {
    closed: boolean;
    worker: Pick<WorkWatchWorker, 'reviewState' | 'running' | 'queued'> | null;
}): boolean => !input.closed && input.worker !== null && isOpenWorker(input.worker);

const isFailedWorker = (worker: WorkWatchWorker): boolean => worker.broken === true;

/** 自动收 done WorkItem 的 CAS 指纹：发现时读到的账本状态（动作前重读再算一遍比对） */
export function acceptCasToken(work: WorkWatchWork): string {
    const itemPart = [...work.workItems]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((item) => `${item.id}:${item.status}:${String(item.updatedAt)}`)
        .join(',');
    return [
        work.id,
        work.flowId ?? '',
        work.flowCurrent ?? '',
        work.closed ? 'closed' : 'open',
        itemPart,
    ].join('|');
}

export type BlockedByKind = 'awaiting-human' | 'awaiting-child' | 'abnormal' | 'no-progress';

export interface BlockedBy {
    kind: BlockedByKind;
    reason: string;
}

export interface AcceptEligibility {
    eligible: boolean;
    /** 挡住验收的原因（人话；空 = 可收） */
    blockers: string[];
}

export interface WorkWatchEvalContext {
    catalog: FlowCatalog;
    /** 全局审批挡默认（Work 级覆写优先） */
    approvalMode: ApprovalMode;
}

/** Work 级归档（close）的结构性拦阻原因（不含审批挡） */
export function workCloseBlockers(input: {
    work: WorkWatchWork;
    view: FlowView;
    templateMissing?: boolean;
}): string[] {
    const { work, view, templateMissing } = input;
    const blockers: string[] = [];
    const items = work.workItems;
    if (items.length === 0) {
        blockers.push('没有 WorkItem（空 Work 不自动归档）');
    } else {
        const notClosed = items.filter((item) => item.status !== 'closed');
        if (notClosed.length > 0) {
            const open = notClosed.filter((item) => item.status === 'open').length;
            const done = notClosed.filter((item) => item.status === 'done').length;
            blockers.push(
                `还有 ${String(notClosed.length)} 条 WorkItem 未 closed（open ${String(open)} / done ${String(done)}）`,
            );
        }
    }
    if (templateMissing === true) blockers.push('工作流模板失效（任务绑定的流不在目录里）');
    const flowError = view.flow === null ? undefined : flowGateError(view);
    if (flowError !== undefined) blockers.push(flowError);
    if (isWorkInProgress({ closed: work.closed, worker: work.worker })) {
        blockers.push('还有在办执行者（执行者会话在跑 / 有待审评审）');
    }
    return blockers;
}

/** 自动收 done WorkItem 的纯资格（不含开关；重读复核也用它） */
export function acceptEligibility(input: {
    work: WorkWatchWork;
    view: FlowView;
    approvalMode: ApprovalMode;
    templateMissing?: boolean;
}): AcceptEligibility {
    const { work, view, approvalMode, templateMissing } = input;
    const blockers: string[] = [];
    const done = work.workItems.filter((item) => item.status === 'done');
    if (done.length === 0) blockers.push('没有已标 done 的 WorkItem 待验收');
    // Work #345：还有 open 的条目就不能验收整张 Work（works.accept 的前置同口径）——
    // 否则「有 done 就报自动挡可收」是误报（#337/#260 这种多条目的 Work 现场会中）。
    const openCount = work.workItems.filter((item) => item.status === 'open').length;
    if (openCount > 0) blockers.push(`还有 ${String(openCount)} 条 WorkItem 是 open（未标 done）：不能验收 Work`);
    if (templateMissing === true) blockers.push('工作流模板失效（任务绑定的流不在目录里）');
    if (approvalMode !== 'auto') blockers.push('当前是「人参与」挡：验收归人');
    const flowError = view.flow === null ? undefined : flowGateError(view);
    if (flowError !== undefined) blockers.push(flowError);
    return { eligible: blockers.length === 0, blockers };
}

/** Work 级归档资格（结构拦阻 + 审批挡）—— 自动挡 close 的纯判据 */
export function closeEligibility(input: {
    work: WorkWatchWork;
    view: FlowView;
    approvalMode: ApprovalMode;
    templateMissing?: boolean;
}): AcceptEligibility {
    const blockers = workCloseBlockers({
        work: input.work,
        view: input.view,
        ...(input.templateMissing === undefined ? {} : { templateMissing: input.templateMissing }),
    });
    if (input.approvalMode !== 'auto') blockers.push('当前是「人参与」挡：验收 / 归档归人');
    return { eligible: blockers.length === 0, blockers };
}

/** 停滞判定的「最后一次进展」时刻：时间线 / 账本 / 执行者，取最大 */
function lastProgressAtOf(work: WorkWatchWork): number {
    const times = [
        work.activity.lastItemAt ?? 0,
        work.activity.lastLedgerAt ?? 0,
        ...work.workItems.map((item) => item.updatedAt),
        ...(work.worker === null ? [] : [work.worker.updatedAt]),
    ];
    return times.reduce((max, at) => (at > max ? at : max), 0);
}

/** 停滞的 blockedBy 分类（判定顺序：等人 → 异常 → 等子 → 真正无进展） */
function classifyBlockedBy(
    work: WorkWatchWork,
    view: FlowView,
    approvalMode: ApprovalMode,
): BlockedBy {
    const activity = work.activity;
    if ((activity.pendingAsks ?? 0) > 0) {
        return { kind: 'awaiting-human', reason: `有 ${String(activity.pendingAsks)} 个提问等人回答` };
    }
    const open = work.workItems.filter((item) => item.status === 'open').length;
    const done = work.workItems.filter((item) => item.status === 'done').length;
    if (done > 0) return { kind: 'awaiting-human', reason: `有 ${String(done)} 条 WorkItem 已标 done 等人验收` };
    if (approvalMode === 'human' && open === 0 && !view.done) {
        return { kind: 'awaiting-human', reason: '人参与挡：流程推进（advance / assess）等人' };
    }
    if (work.worker !== null && work.worker.reviewState === 'pending') {
        return { kind: 'awaiting-human', reason: '执行者已提交评审（review_state=pending），等 owner / 人复核' };
    }
    if (work.worker !== null && isFailedWorker(work.worker)) {
        return { kind: 'abnormal', reason: '执行者会话异常（上一轮失败 / 需人处理）' };
    }
    if (work.worker !== null && isOpenWorker(work.worker)) {
        return { kind: 'awaiting-child', reason: '等 worker（执行者）完成' };
    }
    if (work.worker !== null && work.worker.kind === 'worker') {
        return {
            kind: 'no-progress',
            reason: '执行者会话长期无动静、WorkItem 无进展 —— 可换执行者（由 owner / 人决断，works.spawn）',
        };
    }
    return { kind: 'no-progress', reason: '无人等、无子在办、无异常，只是没有新进展' };
}

const minutesOf = (ms: number): string => {
    const minutes = Math.round(ms / 60_000);
    return minutes >= 1 ? `${String(minutes)} 分钟` : `${String(Math.round(ms / 1000))} 秒`;
};

/** WorkItem 首行（通知 chip 的短标签；全文可能多行） */
const workItemTitleOf = (item: WorkWatchItem): string => (item.workitem.split('\n')[0] ?? '').slice(0, 20);

/** Work 的展示名（`#<number> <title>`；通知 / chip 用） */
const workLabelOf = (work: Pick<WorkWatchWork, 'number' | 'title'>): string =>
    `#${String(work.number)} ${work.title}`;

const templateMissingOf = (context: WorkWatchEvalContext, work: WorkWatchWork): boolean =>
    work.flowId !== null && flowById(context.catalog, work.flowId) === undefined;

// ─── 规则（WatchRule<WorkWatchSnapshot>）────────────────────────────────

const openWorkOf = (snapshot: WorkWatchSnapshot): WorkWatchWork[] => snapshot.works.filter((work) => !work.closed);

/** Work 停滞：在办且久无进展 → blockedBy 分类（等人 / 等子 / 异常 / 无进展） */
export function workStalledRule(options: { staleAfterMs: number }): WatchRule<WorkWatchSnapshot> {
    return {
        kind: 'work-stalled',
        check(snapshot, ctx): readonly Finding[] {
            const out: Finding[] = [];
            for (const work of openWorkOf(snapshot)) {
                // 有 done 待验收的 Work 交给 awaiting-accept 规则统一出（Work #344：同 Work 只出一条通知，
                // 不再「停滞 + 待人验收」两条；停滞时长由 awaiting-accept 带 idleMs 展示）
                if (work.workItems.some((item) => item.status === 'done')) continue;
                // 有待答提问的 Work 交给 ask_pending 收件箱条目（Work #347 u1 回归：
                // 同一根因「有 ask 没人答」只留一条 incident，不再「停滞 + 等你答」重复）
                if ((work.activity.pendingAsks ?? 0) > 0) continue;
                const view = flowView(snapshot.catalog, work.flowId, work.flowCurrent);
                const openItems = work.workItems.filter((item) => item.status === 'open');
                const inProgress = openItems.length > 0 || (!view.assess && view.flow !== null && !view.done);
                if (!inProgress || view.assess) continue;
                const busy =
                    work.activity.running === true ||
                    (work.activity.queued ?? 0) > 0 ||
                    work.worker?.running === true ||
                    (work.worker?.queued ?? 0) > 0;
                if (busy) continue;
                const lastAt = lastProgressAtOf(work);
                const idleMs = ctx.now - lastAt;
                if (lastAt <= 0 || idleMs < options.staleAfterMs) continue;
                const approvalMode = effectiveApprovalMode(work.approvalMode, {
                    approvalMode: snapshot.approvalMode,
                });
                const blockedBy = classifyBlockedBy(work, view, approvalMode);
                out.push({
                    key: `${work.id}:work-stalled`,
                    kind: 'work-stalled',
                    subject: work.id,
                    severity: 'warn',
                    text: `Work ${workLabelOf(work)} 停滞（${minutesOf(idleMs)}无进展）：${blockedBy.reason}`,
                    evidence: {
                        workId: work.id,
                        workNumber: work.number,
                        workTitle: work.title,
                        blockedBy,
                        idleMs,
                        lastProgressAt: lastAt,
                        staleAfterMs: options.staleAfterMs,
                    },
                    suggestedAction:
                        blockedBy.kind === 'awaiting-human'
                            ? '等责任人处理（答提问 / 验收 / 复核）'
                            : blockedBy.kind === 'awaiting-child'
                              ? '等执行者完成'
                              : '由 owner / 人决断：换执行者或介入排查（works.spawn）',
                });
            }
            return out;
        },
    };
}

/** 待人验收：有 done 的 WorkItem（带自动验收资格 + CAS 指纹，动作由组合根做） */
export function workAwaitingAcceptRule(options: { staleAfterMs?: number } = {}): WatchRule<WorkWatchSnapshot> {
    return {
        kind: 'awaiting-accept',
        check(snapshot, ctx): readonly Finding[] {
            const out: Finding[] = [];
            for (const work of openWorkOf(snapshot)) {
                const doneItems = work.workItems.filter((item) => item.status === 'done');
                if (doneItems.length === 0) continue;
                const view = flowView(snapshot.catalog, work.flowId, work.flowCurrent);
                const approvalMode = effectiveApprovalMode(work.approvalMode, {
                    approvalMode: snapshot.approvalMode,
                });
                const eligibility = acceptEligibility({
                    work,
                    view,
                    approvalMode,
                    ...(templateMissingOf(snapshot, work) ? { templateMissing: true } : {}),
                });
                out.push({
                    key: `${work.id}:awaiting-accept`,
                    kind: 'awaiting-accept',
                    subject: work.id,
                    severity: 'info',
                    text:
                        `Work ${workLabelOf(work)} 有 ${String(doneItems.length)} 条 WorkItem 已标 done 待人验收` +
                        `（${doneItems
                            .slice(0, 5)
                            .map((item) => workItemTitleOf(item))
                            .join('、')}）` +
                        (eligibility.eligible ? ' —— 自动挡可收（auto 挡）' : ` —— ${eligibility.blockers.join('；')}`),
                    evidence: {
                        workId: work.id,
                        workNumber: work.number,
                        workTitle: work.title,
                        doneCount: doneItems.length,
                        // 通知里给可点 WorkItem chip（#号 + 首行）
                        doneItems: doneItems.slice(0, 5).map((item) => ({
                            id: item.id,
                            number: item.number,
                            title: workItemTitleOf(item),
                        })),
                        pendingAsks: work.activity.pendingAsks ?? 0,
                        // 同 Work 的停滞信息并进这条（Work #344）；判据与 work-stalled 同源（lastProgressAtOf）
                        idleMs: (() => {
                            const lastAt = lastProgressAtOf(work);
                            return lastAt > 0 ? Math.max(0, ctx.now - lastAt) : 0;
                        })(),
                        ...(options.staleAfterMs === undefined ? {} : { staleAfterMs: options.staleAfterMs }),
                        approvalMode,
                        eligibility,
                        casToken: acceptCasToken(work),
                    },
                    suggestedAction: eligibility.eligible
                        ? '自动挡（auto）：组合根可重读 + CAS 后收掉 done WorkItem'
                        : '待人验收 / 打回（或被 blocker 挡住）',
                });
            }
            return out;
        },
    };
}

/** 自动验收（Work 级归档资格）：WorkItem 全 closed + flow 走完 + 无在办执行者 */
export function workCompleteRule(): WatchRule<WorkWatchSnapshot> {
    return {
        kind: 'work-complete',
        check(snapshot): readonly Finding[] {
            const out: Finding[] = [];
            for (const work of openWorkOf(snapshot)) {
                const view = flowView(snapshot.catalog, work.flowId, work.flowCurrent);
                const templateMissing = templateMissingOf(snapshot, work);
                const blockers = workCloseBlockers({
                    work,
                    view,
                    ...(templateMissing ? { templateMissing: true } : {}),
                });
                if (blockers.length > 0) continue;
                const approvalMode = effectiveApprovalMode(work.approvalMode, {
                    approvalMode: snapshot.approvalMode,
                });
                const eligibility = closeEligibility({
                    work,
                    view,
                    approvalMode,
                    ...(templateMissing ? { templateMissing: true } : {}),
                });
                out.push({
                    key: `${work.id}:work-complete`,
                    kind: 'work-complete',
                    subject: work.id,
                    severity: 'info',
                    text:
                        `Work ${workLabelOf(work)} 已完成（WorkItem 全部验收、流程走完）—— ` +
                        (eligibility.eligible ? '自动挡将归档（close）' : '待人验收 / 归档'),
                    evidence: {
                        workId: work.id,
                        workNumber: work.number,
                        workTitle: work.title,
                        closed: work.workItems.length,
                        approvalMode,
                        eligibility,
                        casToken: acceptCasToken(work),
                    },
                    suggestedAction: eligibility.eligible
                        ? '自动挡（auto）：组合根可重读 + CAS 后归档 Work'
                        : '待人验收 / 归档',
                });
            }
            return out;
        },
    };
}

export interface WorkWatchRuleOptions {
    /** 停滞判定阈值（ms；默认由组合根给，规则不藏默认） */
    staleAfterMs: number;
}

/** 三条 Work 面规则一起装（Work 停滞 / 待人验收 / 自动验收资格） */
export function workWatchRules(options: WorkWatchRuleOptions): readonly WatchRule<WorkWatchSnapshot>[] {
    return [
        workStalledRule({ staleAfterMs: options.staleAfterMs }),
        workAwaitingAcceptRule({ staleAfterMs: options.staleAfterMs }),
        workCompleteRule(),
    ];
}

// ─── 重读复核（组合根动作前用；纯函数）─────────────────────────────────

export type AcceptRecheck =
    | { state: 'ok'; casToken: string }
    | { state: 'already-closed' }
    | { state: 'cas-mismatch'; casToken: string; reason: string }
    | { state: 'ineligible'; casToken: string; reason: string };

/** 自动收 done WorkItem 前的重读判定（重读账本 + CAS + 资格） */
export function recheckAccept(input: {
    work: WorkWatchWork;
    context: WorkWatchEvalContext;
    expectedCas: string;
}): AcceptRecheck {
    const { work, context, expectedCas } = input;
    const casToken = acceptCasToken(work);
    if (casToken !== expectedCas) {
        return { state: 'cas-mismatch', casToken, reason: '重读账本与发现时的 CAS 指纹不一致' };
    }
    if (work.workItems.filter((item) => item.status === 'done').length === 0) {
        return { state: 'already-closed' };
    }
    const view = flowView(context.catalog, work.flowId, work.flowCurrent);
    const approvalMode = effectiveApprovalMode(work.approvalMode, { approvalMode: context.approvalMode });
    const templateMissing = templateMissingOf(context, work);
    const eligibility = acceptEligibility({
        work,
        view,
        approvalMode,
        ...(templateMissing ? { templateMissing: true } : {}),
    });
    if (!eligibility.eligible) {
        return { state: 'ineligible', casToken, reason: eligibility.blockers.join('；') };
    }
    return { state: 'ok', casToken };
}

/** 自动挡归档 Work 前的重读判定（判据换成 close） */
export function recheckClose(input: {
    work: WorkWatchWork;
    context: WorkWatchEvalContext;
    expectedCas: string;
}): AcceptRecheck {
    const { work, context, expectedCas } = input;
    if (work.closed) return { state: 'already-closed' };
    const casToken = acceptCasToken(work);
    if (casToken !== expectedCas) {
        return { state: 'cas-mismatch', casToken, reason: '重读账本与发现时的 CAS 指纹不一致' };
    }
    const view = flowView(context.catalog, work.flowId, work.flowCurrent);
    const approvalMode = effectiveApprovalMode(work.approvalMode, { approvalMode: context.approvalMode });
    const templateMissing = templateMissingOf(context, work);
    const eligibility = closeEligibility({
        work,
        view,
        approvalMode,
        ...(templateMissing ? { templateMissing: true } : {}),
    });
    if (!eligibility.eligible) {
        return { state: 'ineligible', casToken, reason: eligibility.blockers.join('；') };
    }
    return { state: 'ok', casToken };
}
