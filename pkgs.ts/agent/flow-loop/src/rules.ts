// rules.ts —— flow-loop 的纯判定（无 IO；单测主战场）。
//
// 口径（Codex 对齐 Q3 / 批 25 用户拍板；2026-12-28 批退役后改 Work 级）：
//   · flow-loop 是**上层监督 / 恢复**：它可以发现问题，**不能**替执行者判断工作是否做完
//     —— 这里绝不产出 advance / skip / reject / assess 动作（只报告 + 在授权内触发验收）。
//   · 三动作按序：
//       1) 停滞检测 + blockedBy（区分 等人 / 等子 / 异常 / 真正无进展）；
//       2) 识别待评估、模板失效、遗留待验收 → 通知责任人（不自动选阶段）；
//       3) 自动挡满足条件时触发「收掉 done 的 WorkItem」—— 独立开关；默认自动挡开启（bot 代驾：readonly=false, autoAccept=true）；重读账本 + 授权检查 + CAS + 幂等。
//   · 规则吃纯快照（组合根注入读端口拼出来），不认识房间 / SQL / BotRuntime。
//   · 批（work_batches）2026-12-28 已退役：快照只有 Work 级 flow 游标 + WorkItem 列表。

import {
    effectiveApprovalMode,
    flowById,
    flowGateError,
    flowView,
    type ApprovalMode,
    type FlowCatalog,
    type FlowView,
} from '@diy-agent/protocol';

// ─── 快照形状（组合根按它拼；纯数据，无类实例）────────────────────────

export interface FlowLoopWorkItemSnapshot {
    id: string;
    workitem: string;
    status: 'open' | 'done' | 'closed';
    updatedAt: number;
}

/**
 * 这个 Work 的执行者（2026-12-30 执行者建模 v3 / Work #305：executor = worker_bot_id ?? owner_bot_id；
 * 没有生命周期状态机 —— 状态全部派生：谁负责 = 执行者，在不在跑 = 会话 activity，交付 = review_state）。
 */
export interface FlowLoopWorkerSnapshot {
    /** 执行者 bot（worker_bot_id ?? owner_bot_id；无「未分配」态） */
    botId: string | null;
    /** 'worker' = 派了 worker；'owner' = owner 自做（没有 worker 会话） */
    kind: 'worker' | 'owner';
    /** 执行者会话（只有 worker 有；owner 自做 / 无会话 = null） */
    sessionId: string | null;
    /** 评审态（not_requested / pending / approved / rejected / merged / abandoned） */
    reviewState: string;
    /** 会话 activity：此刻有轮在跑 */
    running?: boolean;
    /** 会话 activity：排队中的投递数 */
    queued?: number;
    /** 会话 activity：上一轮要人管（失败 / 截断 / 超时…） */
    broken?: boolean;
    updatedAt: number;
}

/**
 * 「在办」判据（定稿 ④）：Work open 且（执行者会话 activity running/queued 或 review_state=pending）。
 * **不能**写成 worker_bot_id 非空 —— 派了 worker 但会话没在跑、也没交审，不算在办。
 */
export const isOpenWorker = (
    worker: Pick<FlowLoopWorkerSnapshot, 'reviewState' | 'running' | 'queued'>,
): boolean => worker.running === true || (worker.queued ?? 0) > 0 || worker.reviewState === 'pending';

/** Work open 且执行者在办（Work 归档后一律不算在办） */
export const isWorkInProgress = (input: {
    closed: boolean;
    worker: Pick<FlowLoopWorkerSnapshot, 'reviewState' | 'running' | 'queued'> | null;
}): boolean => !input.closed && input.worker !== null && isOpenWorker(input.worker);

/** 异常执行者：会话上一轮失败 / 截断 / 需人管（派生自 activity.broken，不看生命周期状态） */
const isFailedWorker = (worker: FlowLoopWorkerSnapshot): boolean => worker.broken === true;

export interface FlowLoopActivitySnapshot {
    /** 最近一条时间线条目的时刻（房间活动） */
    lastItemAt?: number;
    /** 内存侧：有轮在跑（不懒建房间，只看已激活的 actor） */
    running?: boolean;
    /** 排队未处理的投递数 */
    queued?: number;
    /** 待答提问数（等人回答） */
    pendingAsks?: number;
    /** 账本最近一次变化时刻（WorkItem / 委派 updatedAt 的最大值） */
    lastLedgerAt?: number;
}

export interface FlowLoopWorkSnapshot {
    work: {
        id: string;
        title: string;
        flowId: string | null;
        /** flow 游标（`work_works.flow_current`）：阶段 id | '__assess__' | null */
        flowCurrent: string | null;
        approvalMode: ApprovalMode | null;
        closed: boolean;
    };
    workItems: readonly FlowLoopWorkItemSnapshot[];
    worker: FlowLoopWorkerSnapshot | null;
    activity: FlowLoopActivitySnapshot;
}

export interface FlowLoopContextSnapshot {
    catalog: FlowCatalog;
    /** 全局审批挡默认（任务级覆写优先） */
    approvalMode: ApprovalMode;
}

// ─── 配置（只读 / 自动挡开关；默认自动挡开启）─────────────────────────

export interface FlowLoopSettings {
    /** 只读模式（默认 false）：设为 true 是主动关闭 —— 只检测 + 记录，**不通知、不写账** */
    readonly: boolean;
    /** 自动挡独立开关（默认 true，bot 代驾）：满足资格（auto 审批挡 + 有 done 待验收）时自动收掉 done WorkItem；仍需 readonly=false */
    autoAccept: boolean;
    /** 通知责任人（默认 true；readonly=true 时不发） */
    notify: boolean;
    /** 停滞判定阈值（毫秒；默认 30 分钟） */
    staleAfterMs: number;
    /** 定时兜底扫描间隔（毫秒；默认 60 秒；0 = 不定时） */
    scanIntervalMs: number;
}

export const DEFAULT_FLOW_LOOP_SETTINGS: Readonly<FlowLoopSettings> = Object.freeze({
    readonly: false,
    autoAccept: true,
    notify: true,
    staleAfterMs: 30 * 60 * 1000,
    scanIntervalMs: 60 * 1000,
});

const bool = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);
const nonNegativeInt = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;

/** 配置归一（读盘 / RPC 进来的原始值都要过这里；坏了回缺省，不抛） */
export function normalizeFlowLoopSettings(raw: unknown): FlowLoopSettings {
    const doc = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    return {
        readonly: bool(doc['readonly'], DEFAULT_FLOW_LOOP_SETTINGS.readonly),
        autoAccept: bool(doc['autoAccept'], DEFAULT_FLOW_LOOP_SETTINGS.autoAccept),
        notify: bool(doc['notify'], DEFAULT_FLOW_LOOP_SETTINGS.notify),
        staleAfterMs: nonNegativeInt(doc['staleAfterMs'], DEFAULT_FLOW_LOOP_SETTINGS.staleAfterMs),
        scanIntervalMs: nonNegativeInt(doc['scanIntervalMs'], DEFAULT_FLOW_LOOP_SETTINGS.scanIntervalMs),
    };
}

// ─── 判定结果（findings）──────────────────────────────────────────────

/** 停滞的原因分类：等人 / 等子 / 异常 / 真正无进展 */
export type BlockedByKind = 'awaiting-human' | 'awaiting-child' | 'abnormal' | 'no-progress';

export interface FlowLoopBlockedBy {
    kind: BlockedByKind;
    reason: string;
}

export type FlowLoopFindingKind =
    /** 停滞（带 blockedBy 分类） */
    | 'stalled'
    /** flow 待评估（换流 / 模板改版 / 当前阶段已不在模板里）—— 不自动选阶段 */
    | 'assess-needed'
    /** 任务绑定的工作流模板不存在（模板失效） */
    | 'template-missing'
    /** WorkItem 已全 done，但 flow 停在某阶段没推进（不自动推进 / 跳过） */
    | 'flow-incomplete'
    /** 遗留待验收（有 done 的 WorkItem 还没验收 / 打回；Work 级验收） */
    | 'awaiting-accept'
    /** Work 已完成（WorkItem 全部 closed + flow 走完 + 无在办执行者）—— 自动挡归档 / 人参与挡待人验收 */
    | 'work-complete';

export interface FlowLoopAcceptEligibility {
    eligible: boolean;
    /** 挡住验收的原因（人话；空 = 可收） */
    blockers: string[];
}

export interface FlowLoopFinding {
    kind: FlowLoopFindingKind;
    severity: 'info' | 'warn';
    workId: string;
    workTitle: string;
    /** 给责任人看的一句话 */
    message: string;
    /** kind=stalled 时必带 */
    blockedBy?: FlowLoopBlockedBy;
    /** kind=awaiting-accept 时带：自动挡资格（纯判据，不含开关） */
    eligibility?: FlowLoopAcceptEligibility;
    /** CAS 指纹（自动收 done WorkItem 用；发现时读到的账本状态） */
    casToken?: string;
    /** 用于去重/指纹的稳定细节串（同指纹不重复通知） */
    detail?: string;
}

export interface FlowLoopEvaluateInput {
    snapshot: FlowLoopWorkSnapshot;
    context: FlowLoopContextSnapshot;
    now: number;
    staleAfterMs: number;
}

// ─── 纯函数：Work 级推导 ─────────────────────────────────────────────

/**
 * 自动收 done WorkItem 的 CAS 指纹：发现时读到的账本状态
 * （task 的 flow 游标 + WorkItem 状态 / updatedAt）。
 * 动作前重读账本再算一遍：不一致 → 不写（CAS 失配），等下一轮扫描重新判定。
 */
export function acceptCasToken(snapshot: FlowLoopWorkSnapshot): string {
    const itemPart = [...snapshot.workItems]
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((item) => `${item.id}:${item.status}:${item.updatedAt}`)
        .join(',');
    return [
        snapshot.work.id,
        snapshot.work.flowId ?? '',
        snapshot.work.flowCurrent ?? '',
        snapshot.work.closed ? 'closed' : 'open',
        itemPart,
    ].join('|');
}

/**
 * Work 级归档（close）的结构性拦阻原因（不含审批挡）：
 *   · 必须有 WorkItem 且全部 closed；
 *   · flow 走完（无 flow 或 current=null，不在待评估）；
 *   · 模板未失效；
 *   · 没有在办执行者（Work open 且 执行者会话 activity running/queued 或 review_state=pending）。
 * 空数组 = 结构上可以归档（自动挡直接关；人参与挡等人验收）。
 */
export function workCloseBlockers(input: {
    snapshot: FlowLoopWorkSnapshot;
    view: FlowView;
    templateMissing?: boolean;
}): string[] {
    const { snapshot, view, templateMissing } = input;
    const blockers: string[] = [];
    const items = snapshot.workItems;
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
    if (isWorkInProgress({ closed: snapshot.work.closed, worker: snapshot.worker })) {
        blockers.push('还有在办执行者（执行者会话在跑 / 有待审评审）');
    }
    return blockers;
}

/** Work 级归档资格（结构拦阻 + 审批挡）—— 自动挡 close 的纯判据 */
export function closeEligibility(input: {
    snapshot: FlowLoopWorkSnapshot;
    view: FlowView;
    approvalMode: ApprovalMode;
    templateMissing?: boolean;
}): FlowLoopAcceptEligibility {
    const blockers = workCloseBlockers({
        snapshot: input.snapshot,
        view: input.view,
        ...(input.templateMissing === undefined ? {} : { templateMissing: input.templateMissing }),
    });
    if (input.approvalMode !== 'auto') blockers.push('当前是「人参与」挡：验收 / 归档归人');
    return { eligible: blockers.length === 0, blockers };
}

/** 自动挡资格（纯判据；不看 flow-loop 自身的 readonly / autoAccept 开关） */
export function acceptEligibility(input: {
    snapshot: FlowLoopWorkSnapshot;
    view: FlowView;
    approvalMode: ApprovalMode;
    /** 任务绑了 flowId 但目录里找不到那条流（模板失效）→ 先修模板再收，不自动收 */
    templateMissing?: boolean;
}): FlowLoopAcceptEligibility {
    const { snapshot, view, approvalMode, templateMissing } = input;
    const blockers: string[] = [];
    const done = snapshot.workItems.filter((item) => item.status === 'done');
    if (done.length === 0) blockers.push('没有已标 done 的 WorkItem 待验收');
    if (templateMissing === true) blockers.push('工作流模板失效（任务绑定的流不在目录里）');
    if (approvalMode !== 'auto') blockers.push('当前是「人参与」挡：验收归人');
    const flowError = view.flow === null ? undefined : flowGateError(view);
    if (flowError !== undefined) blockers.push(flowError);
    return { eligible: blockers.length === 0, blockers };
}

/** 停滞判定的「最后一次进展」时刻：时间线 / 账本 / 委派，取最大 */
function lastProgressAtOf(snapshot: FlowLoopWorkSnapshot): number {
    const times = [
        snapshot.activity.lastItemAt ?? 0,
        snapshot.activity.lastLedgerAt ?? 0,
        ...snapshot.workItems.map((item) => item.updatedAt),
        ...(snapshot.worker === null ? [] : [snapshot.worker.updatedAt]),
    ];
    return times.reduce((max, at) => (at > max ? at : max), 0);
}

/**
 * 停滞的 blockedBy 分类（判定顺序：等人 → 异常 → 等子 → 真正无进展）。
 */
function classifyBlockedBy(
    snapshot: FlowLoopWorkSnapshot,
    view: FlowView,
    approvalMode: ApprovalMode,
): FlowLoopBlockedBy {
    const activity = snapshot.activity;
    if ((activity.pendingAsks ?? 0) > 0) {
        return { kind: 'awaiting-human', reason: `有 ${String(activity.pendingAsks)} 个提问等人回答` };
    }
    const open = snapshot.workItems.filter((item) => item.status === 'open').length;
    const done = snapshot.workItems.filter((item) => item.status === 'done').length;
    if (done > 0) {
        return { kind: 'awaiting-human', reason: `有 ${String(done)} 条 WorkItem 已标 done 等人验收` };
    }
    if (approvalMode === 'human' && open === 0 && !view.done) {
        return { kind: 'awaiting-human', reason: '人参与挡：流程推进（advance / assess）等人' };
    }
    if (snapshot.worker !== null && snapshot.worker.reviewState === 'pending') {
        return { kind: 'awaiting-human', reason: '执行者已提交评审（review_state=pending），等 owner / 人复核' };
    }
    if (snapshot.worker !== null && isFailedWorker(snapshot.worker)) {
        return { kind: 'abnormal', reason: '执行者会话异常（上一轮失败 / 需人处理）' };
    }
    if (snapshot.worker !== null && isOpenWorker(snapshot.worker)) {
        return { kind: 'awaiting-child', reason: '等 worker（执行者）完成' };
    }
    if (snapshot.worker !== null && snapshot.worker.kind === 'worker') {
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

const stageTitleOf = (view: FlowView): string => {
    if (view.current === null) return '已走完';
    if (view.assess) return '待评估';
    return view.steps.find((step) => step.id === view.current)?.title ?? view.current;
};

/**
 * 一个任务的纯判定（全部 findings，按稳定顺序）。
 *
 * 注意：这里**不会**产出 advance / skip / reject / assess —— flow-loop 只能报告问题与
 * （在授权与开关内）触发「收掉 done 的 WorkItem」（自动挡）。
 */
export function evaluateWork(input: FlowLoopEvaluateInput): FlowLoopFinding[] {
    const { snapshot, context, now, staleAfterMs } = input;
    const work = snapshot.work;
    if (work.closed) return [];

    const findings: FlowLoopFinding[] = [];
    const workBase = { workId: work.id, workTitle: work.title };
    const view = flowView(context.catalog, work.flowId, work.flowCurrent);

    // 模板失效：任务绑了 flowId，但目录里找不到那条流
    const templateMissing = work.flowId !== null && flowById(context.catalog, work.flowId) === undefined;
    if (templateMissing) {
        findings.push({
            kind: 'template-missing',
            severity: 'warn',
            ...workBase,
            message:
                `任务「${work.title}」绑定的工作流「${work.flowId}」已不在模板目录里（模板失效）——` +
                '请责任人重选工作流或改回普通态（flow-loop 不自动改流 / 选阶段）。',
            detail: `flowId=${work.flowId}`,
        });
    }

    const approvalMode = effectiveApprovalMode(work.approvalMode, { approvalMode: context.approvalMode });
    const openItems = snapshot.workItems.filter((item) => item.status === 'open');
    const doneItems = snapshot.workItems.filter((item) => item.status === 'done');

    // 1) 待评估 → 通知责任人，不自动选阶段
    if (view.assess) {
        findings.push({
            kind: 'assess-needed',
            severity: 'warn',
            ...workBase,
            message:
                `任务「${work.title}」的 flow 待评估：当前阶段已失效（换流 / 模板改版）——` +
                '请责任人评估并选一个阶段（flow-loop 不自动选阶段）。',
            detail: `current=${view.current ?? ''}`,
        });
    }

    // 2) 遗留待验收：有 done 的 WorkItem 还没验收 / 打回（含自动挡资格）→ 通知责任人
    if (doneItems.length > 0) {
        const eligibility = acceptEligibility({ snapshot, view, approvalMode, templateMissing });
        findings.push({
            kind: 'awaiting-accept',
            severity: 'info',
            ...workBase,
            message:
                `任务「${work.title}」有 ${String(doneItems.length)} 条 WorkItem 已标 done 待人验收` +
                `（${doneItems
                    .slice(0, 5)
                    .map((item) => (item.workitem.split('\n')[0] ?? '').slice(0, 20))
                    .join('、')}）—— 请验收或打回。`,
            eligibility,
            casToken: acceptCasToken(snapshot),
            detail: `done=${String(doneItems.length)};eligible=${eligibility.eligible ? '1' : '0'};blockers=${eligibility.blockers.join('|')};`,
        });
    }

    // 2b) Work 级完成（WorkItem 全部 closed + flow 走完 + 无在办执行者）：自动挡归档 / 人参与挡待人验收
    const closeBlockers = workCloseBlockers({ snapshot, view, templateMissing });
    if (closeBlockers.length === 0) {
        const eligibility = closeEligibility({ snapshot, view, approvalMode, templateMissing });
        findings.push({
            kind: 'work-complete',
            severity: 'info',
            ...workBase,
            message:
                `任务「${work.title}」已完成（WorkItem 全部验收、流程走完）—— ` +
                (eligibility.eligible ? '自动挡将归档（close）。' : '待人验收 / 归档。'),
            eligibility,
            casToken: acceptCasToken(snapshot),
            detail: `closed=${String(snapshot.workItems.length)};eligible=${eligibility.eligible ? '1' : '0'};blockers=${eligibility.blockers.join('|')};`,
        });
    }

    // 3) flow 没走完但 WorkItem 已全 done：需要执行者推进 / 跳过（flow-loop 不推）
    if (!view.assess && view.flow !== null && !view.done && openItems.length === 0) {
        findings.push({
            kind: 'flow-incomplete',
            severity: 'info',
            ...workBase,
            message:
                `任务「${work.title}」WorkItem 已全 done，但工作流还停在「${stageTitleOf(view)}」——` +
                '请执行者推进或跳过（flow-loop 不自动推进 / 跳过 / 打回）。',
            detail: `current=${view.current ?? ''};stage=${stageTitleOf(view)}`,
        });
    }

    // 4) 停滞检测（只针对在办的 Work）→ 生成 blockedBy
    const inProgress = openItems.length > 0 || (!view.assess && view.flow !== null && !view.done);
    if (inProgress && !view.assess) {
        // busy 的口径（2026-12-30 v3）：Work 房间活动 **或** 执行者会话 activity（running/queued）——
        // 执行者跑长轮时 Work 房间 actor 可能什么都不动，只看 activity 会误报 stalled。
        const busy =
            snapshot.activity.running === true ||
            (snapshot.activity.queued ?? 0) > 0 ||
            snapshot.worker?.running === true ||
            (snapshot.worker?.queued ?? 0) > 0;
        const lastAt = lastProgressAtOf(snapshot);
        const idle = now - lastAt;
        if (!busy && lastAt > 0 && idle >= staleAfterMs) {
            const blockedBy = classifyBlockedBy(snapshot, view, approvalMode);
            findings.push({
                kind: 'stalled',
                severity: 'warn',
                ...workBase,
                message: `任务「${work.title}」停滞（${minutesOf(idle)}无进展）：${blockedBy.reason}。`,
                blockedBy,
                detail: `blockedBy=${blockedBy.kind}`,
            });
        }
    }

    return findings;
}

// ─── 去重 / 指纹 / 通知文案 ───────────────────────────────────────────

/** 同一 finding 的身份（跨扫描稳定）：任务 + kind */
export function findingKey(finding: FlowLoopFinding): string {
    return `${finding.workId}:${finding.kind}`;
}

/** 同身份下「内容变了没有」的指纹（变了才重新通知；同指纹只通知一次，直到 finding 消失或指纹变化） */
export function findingFingerprint(finding: FlowLoopFinding): string {
    const blocked = finding.blockedBy === undefined ? '' : `${finding.blockedBy.kind}:${finding.blockedBy.reason}`;
    const eligibility =
        finding.eligibility === undefined
            ? ''
            : `${finding.eligibility.eligible ? '1' : '0'}:${finding.eligibility.blockers.join('|')}`;
    const base = [finding.kind, blocked, eligibility];
    return (finding.detail ?? '') === '' ? base.join('#') : [...base, finding.detail].join('#');
}

/** 通知正文（给责任人看；统一前缀，便于人一眼认出是监督器发的） */
export function formatFindingText(finding: FlowLoopFinding): string {
    return `【flow-loop】${finding.message}`;
}

// ─── 自动挡前重读（纯函数：组合根 / supervisor 共用）────────────────────

export type FlowLoopAcceptRecheck =
    | { state: 'ok'; casToken: string }
    | { state: 'already-closed' }
    | { state: 'cas-mismatch'; casToken: string; reason: string }
    | { state: 'ineligible'; casToken: string; reason: string };

/**
 * 自动收 done WorkItem 前的重读判定（「重读账本 + CAS」的纯部分）：
 *   · 重读的 CAS 指纹与发现时不一致 → cas-mismatch（不写；等下一轮扫描重新判定）；
 *   · 重算资格（done 条 / flow 闸 / 审批挡 / 模板）不过 → ineligible；
 *   · 没有 done 条目了 → already-closed；
 *   · 都过 → ok。
 */
export function recheckAccept(input: {
    snapshot: FlowLoopWorkSnapshot;
    context: FlowLoopContextSnapshot;
    expectedCas: string;
}): FlowLoopAcceptRecheck {
    const { snapshot, context, expectedCas } = input;
    const casToken = acceptCasToken(snapshot);
    if (casToken !== expectedCas) {
        return { state: 'cas-mismatch', casToken, reason: '重读账本与发现时的 CAS 指纹不一致' };
    }
    const done = snapshot.workItems.filter((item) => item.status === 'done');
    if (done.length === 0) return { state: 'already-closed' };
    const view = flowView(context.catalog, snapshot.work.flowId, snapshot.work.flowCurrent);
    const approvalMode = effectiveApprovalMode(snapshot.work.approvalMode, {
        approvalMode: context.approvalMode,
    });
    const templateMissing =
        snapshot.work.flowId !== null && flowById(context.catalog, snapshot.work.flowId) === undefined;
    const eligibility = acceptEligibility({ snapshot, view, approvalMode, templateMissing });
    if (!eligibility.eligible) {
        return { state: 'ineligible', casToken, reason: eligibility.blockers.join('；') };
    }
    return { state: 'ok', casToken };
}

/**
 * 自动挡归档 Work 前的重读判定（同 recheckAccept 的结构，判据换成 close）：
 *   · 重读的 CAS 与发现时不一致 → cas-mismatch；
 *   · Work 已 closed → already-closed；
 *   · 结构拦阻 / 审批挡不过 → ineligible；
 *   · 都过 → ok。
 */
export function recheckClose(input: {
    snapshot: FlowLoopWorkSnapshot;
    context: FlowLoopContextSnapshot;
    expectedCas: string;
}): FlowLoopAcceptRecheck {
    const { snapshot, context, expectedCas } = input;
    if (snapshot.work.closed) return { state: 'already-closed' };
    const casToken = acceptCasToken(snapshot);
    if (casToken !== expectedCas) {
        return { state: 'cas-mismatch', casToken, reason: '重读账本与发现时的 CAS 指纹不一致' };
    }
    const view = flowView(context.catalog, snapshot.work.flowId, snapshot.work.flowCurrent);
    const approvalMode = effectiveApprovalMode(snapshot.work.approvalMode, {
        approvalMode: context.approvalMode,
    });
    const templateMissing =
        snapshot.work.flowId !== null && flowById(context.catalog, snapshot.work.flowId) === undefined;
    const eligibility = closeEligibility({ snapshot, view, approvalMode, templateMissing });
    if (!eligibility.eligible) {
        return { state: 'ineligible', casToken, reason: eligibility.blockers.join('；') };
    }
    return { state: 'ok', casToken };
}
