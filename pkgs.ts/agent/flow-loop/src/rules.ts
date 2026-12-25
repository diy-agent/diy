// rules.ts —— flow-loop 的纯判定（无 IO；单测主战场）。
//
// 口径（Codex 对齐 Q3 / 批 25 用户拍板）：
//   · flow-loop 是**上层监督 / 恢复**：它可以发现问题，**不能**替执行者判断工作是否做完
//     —— 这里绝不产出 advance / skip / reject / assess 动作（只报告 + 在授权内触发 accept）。
//   · 首批三动作按序：
//       1) 停滞检测 + blockedBy（区分 等人 / 等子 / 异常 / 真正无进展）；
//       2) 识别待评估、模板失效、遗留未收批 → 通知责任人（不自动选阶段）；
//       3) 自动挡满足条件时触发 accept —— 独立开关；默认只读；重读账本 + 授权检查 + CAS + 幂等。
//   · 规则吃纯快照（组合根注入读端口拼出来），不认识房间 / SQL / BotRuntime。

import {
    batchFlowView,
    deriveBatchStatus,
    effectiveApprovalMode,
    flowById,
    flowGateError,
    statusWithFlow,
    type ApprovalMode,
    type BatchFlowState,
    type BatchFlowView,
    type BatchStatus,
    type FlowCatalog,
} from '@diy-agent/protocol';

// ─── 快照形状（组合根按它拼；纯数据，无类实例）────────────────────────

export interface FlowLoopNoteSnapshot {
    id: string;
    text: string;
    /** todo = 等 bot 改；check = bot 说改完了、等人复查；done = 人收掉 */
    state: 'todo' | 'check' | 'done';
}

export interface FlowLoopBatchSnapshot {
    id: string;
    title: string;
    /** 收批时刻；null = 还开着 */
    closedAt: number | null;
    closedReason: string | null;
    /** 批上的 flow 状态（只记当前阶段） */
    flow: BatchFlowState | null;
    /** 批内需求 id（有序） */
    requirements: readonly string[];
    notes: readonly FlowLoopNoteSnapshot[];
    /** 存库的派生状态（view 里会按 flow 再校正） */
    status: BatchStatus;
    createdAt: number;
    updatedAt: number;
}

export interface FlowLoopRequirementSnapshot {
    id: string;
    requirement: string;
    status: 'open' | 'done' | 'closed';
    updatedAt: number;
}

/** 这个任务作为父的委派（子任务）—— 只取判定要用的列 */
export interface FlowLoopDelegationSnapshot {
    id: string;
    childTaskId: string | null;
    /** creating / active / settled / failed / stopped（委派记录的状态） */
    status: string;
    updatedAt: number;
}

/** 最近一次 loop 退出事实（内存侧采集；重启丢失是已知的） */
export interface FlowLoopLoopEndSnapshot {
    at: number;
    outcome: 'complete' | 'blocked' | 'handoff' | 'exited';
    reason?: string;
}

export interface FlowLoopActivitySnapshot {
    /** 最近一条时间线条目的时刻（房间活动） */
    lastItemAt?: number;
    /** 内存侧：有轮在跑（不懒建房间，只看已激活的 actor） */
    running?: boolean;
    /** 排队未处理的投递数 */
    queued?: number;
    /** 待答提问数（等人回答） */
    pendingAsks?: number;
    /** 账本最近一次变化时刻（批 / 需求 / 委派 updatedAt 的最大值） */
    lastLedgerAt?: number;
}

export interface FlowLoopTaskSnapshot {
    task: {
        id: string;
        title: string;
        flowId: string | null;
        approvalMode: ApprovalMode | null;
        closed: boolean;
    };
    batches: readonly FlowLoopBatchSnapshot[];
    requirements: readonly FlowLoopRequirementSnapshot[];
    delegations: readonly FlowLoopDelegationSnapshot[];
    activity: FlowLoopActivitySnapshot;
    lastLoopEnd?: FlowLoopLoopEndSnapshot;
}

export interface FlowLoopContextSnapshot {
    catalog: FlowCatalog;
    /** 全局审批挡默认（任务级覆写优先） */
    approvalMode: ApprovalMode;
}

// ─── 配置（只读 / 自动挡开关；默认只读）───────────────────────────────

export interface FlowLoopSettings {
    /** 只读模式（默认 true）：只检测 + 记录，**不通知、不写账**。关掉才允许对外动作 */
    readonly: boolean;
    /** 自动挡独立开关（默认 false）：满足资格（auto 审批挡 + 闸门全过）时自动 accept；仍需 readonly=false */
    autoAccept: boolean;
    /** 通知责任人（默认 true；readonly=true 时不发） */
    notify: boolean;
    /** 停滞判定阈值（毫秒；默认 30 分钟） */
    staleAfterMs: number;
    /** 定时兜底扫描间隔（毫秒；默认 60 秒；0 = 不定时） */
    scanIntervalMs: number;
    /** 同一 finding 的通知去重冷却（毫秒；默认 10 分钟） */
    notifyCooldownMs: number;
}

export const DEFAULT_FLOW_LOOP_SETTINGS: Readonly<FlowLoopSettings> = Object.freeze({
    readonly: true,
    autoAccept: false,
    notify: true,
    staleAfterMs: 30 * 60 * 1000,
    scanIntervalMs: 60 * 1000,
    notifyCooldownMs: 10 * 60 * 1000,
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
        notifyCooldownMs: nonNegativeInt(doc['notifyCooldownMs'], DEFAULT_FLOW_LOOP_SETTINGS.notifyCooldownMs),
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
    /** 批待评估（换流 / 模板改版 / 当前阶段已不在模板里）—— 不自动选阶段 */
    | 'assess-needed'
    /** 任务绑定的工作流模板不存在（模板失效） */
    | 'template-missing'
    /** 需求已全 done，但 flow 停在某阶段没推进（不自动推进 / 跳过） */
    | 'flow-incomplete'
    /** 遗留未收批（已达收批条件但还没收） */
    | 'awaiting-accept';

export interface FlowLoopAcceptEligibility {
    eligible: boolean;
    /** 挡住收批的原因（人话；空 = 可收） */
    blockers: string[];
}

export interface FlowLoopFinding {
    kind: FlowLoopFindingKind;
    severity: 'info' | 'warn';
    taskId: string;
    taskTitle: string;
    batchId?: string;
    batchTitle?: string;
    /** 给责任人看的一句话 */
    message: string;
    /** kind=stalled 时必带 */
    blockedBy?: FlowLoopBlockedBy;
    /** kind=awaiting-accept 时带：自动挡资格（纯判据，不含开关） */
    eligibility?: FlowLoopAcceptEligibility;
    /** 批的 CAS 指纹（自动 accept 用；发现时读到的账本状态） */
    casToken?: string;
    /** 用于去重/指纹的稳定细节串（同指纹不重复通知） */
    detail?: string;
}

export interface FlowLoopEvaluateInput {
    snapshot: FlowLoopTaskSnapshot;
    context: FlowLoopContextSnapshot;
    now: number;
    staleAfterMs: number;
}

// ─── 纯函数：批级推导 ─────────────────────────────────────────────────

/** 需求状态表（id → 快照） */
function requirementMapOf(
    requirements: readonly FlowLoopRequirementSnapshot[],
): Map<string, FlowLoopRequirementSnapshot> {
    return new Map(requirements.map((item) => [item.id, item]));
}

/**
 * 批的 CAS 指纹：**发现时**读到的批状态（含批内需求状态 / 修改要求 / flow 游标 / updatedAt）。
 * 自动 accept 前重读账本再算一遍：不一致 → 不写（CAS 失配），等下一轮扫描重新判定。
 */
export function batchCasToken(
    batch: FlowLoopBatchSnapshot,
    requirements: readonly FlowLoopRequirementSnapshot[],
): string {
    const reqMap = requirementMapOf(requirements);
    const reqPart = batch.requirements
        .map((id) => `${id}:${reqMap.get(id)?.status ?? 'missing'}`)
        .join(',');
    const notePart = batch.notes.map((note) => `${note.id}:${note.state}`).join(',');
    return [
        batch.id,
        batch.closedAt === null ? 'open' : `closed:${String(batch.closedAt)}`,
        JSON.stringify(batch.flow ?? null),
        reqPart,
        notePart,
        String(batch.updatedAt),
    ].join('|');
}

/** 自动挡资格（纯判据；不看 flow-loop 自身的 readonly / autoAccept 开关） */
export function acceptEligibility(input: {
    batch: FlowLoopBatchSnapshot;
    view: BatchFlowView;
    requirements: readonly FlowLoopRequirementSnapshot[];
    approvalMode: ApprovalMode;
    /** 任务绑了 flowId 但目录里找不到那条流（模板失效）→ 先修模板再收批，不自动收 */
    templateMissing?: boolean;
}): FlowLoopAcceptEligibility {
    const { batch, view, requirements, approvalMode, templateMissing } = input;
    const blockers: string[] = [];
    if (batch.closedAt !== null || batch.status === 'closed') blockers.push('批已关闭');
    if (batch.requirements.length === 0) blockers.push('批里没有需求');
    if (templateMissing === true) blockers.push('工作流模板失效（任务绑定的流不在目录里）');
    const reqMap = requirementMapOf(requirements);
    const open = batch.requirements.filter((id) => reqMap.get(id)?.status === 'open');
    if (open.length > 0) blockers.push(`还有 ${String(open.length)} 条需求没标 done`);
    const pendingNotes = batch.notes.filter((note) => note.state !== 'done');
    if (pendingNotes.length > 0) blockers.push(`还有 ${String(pendingNotes.length)} 条修改要求没收掉`);
    const flowError = flowGateError(view);
    if (flowError !== undefined) blockers.push(flowError);
    if (approvalMode !== 'auto') blockers.push('当前是「人参与」挡：批验收归人');
    return { eligible: blockers.length === 0, blockers };
}

/** 批的派生状态（与 RPC / UI 同一份算法） */
function batchStatusOf(
    batch: FlowLoopBatchSnapshot,
    view: BatchFlowView,
    requirements: readonly FlowLoopRequirementSnapshot[],
): BatchStatus {
    const reqMap = requirementMapOf(requirements);
    // 找到的需求按它的状态算；批里引用了已删的需求按 'missing'（不是 open，与 store 派生一致）
    const statuses: string[] = batch.requirements.map((id) => reqMap.get(id)?.status ?? 'missing');
    // 需求状态里 open 还在 → in_progress；done/closed 混着算「都标完了」（与 store 派生一致）
    const raw = deriveBatchStatus({
        closed: batch.closedAt !== null,
        requirementStatuses: statuses,
        flowDone: view.done,
    });
    return statusWithFlow(raw, view);
}

/** 停滞判定的「最后一次进展」时刻：时间线 / 账本 / 委派 / loop 退出，取最大 */
function lastProgressAtOf(snapshot: FlowLoopTaskSnapshot, batch: FlowLoopBatchSnapshot): number {
    const reqUpdated = snapshot.requirements
        .filter((item) => batch.requirements.includes(item.id))
        .map((item) => item.updatedAt);
    const times = [
        snapshot.activity.lastItemAt ?? 0,
        snapshot.activity.lastLedgerAt ?? 0,
        batch.updatedAt,
        snapshot.lastLoopEnd?.at ?? 0,
        ...reqUpdated,
        ...snapshot.delegations.map((row) => row.updatedAt),
    ];
    return times.reduce((max, at) => (at > max ? at : max), 0);
}

/**
 * 停滞的 blockedBy 分类（判定顺序：等人 → 异常 → 等子 → 真正无进展）。
 *
 * 分类只看快照里的客观信号：
 *   · 等人：待答提问 / bot 已回复等人复查的修改要求（check）/ 循环 handoff 交还人 /
 *           人参与挡且需求已全 done（流程推进或验收归人）
 *   · 异常：循环停在 blocked / exited（有 reason 带上）/ 委派子任务失败或停止
 *   · 等子：有在办委派（creating / active）
 *   · 无进展：以上都不是，只是长时间没人动
 */
function classifyBlockedBy(
    snapshot: FlowLoopTaskSnapshot,
    batch: FlowLoopBatchSnapshot,
    view: BatchFlowView,
    requirements: readonly FlowLoopRequirementSnapshot[],
    approvalMode: ApprovalMode,
): FlowLoopBlockedBy {
    const activity = snapshot.activity;
    if ((activity.pendingAsks ?? 0) > 0) {
        return { kind: 'awaiting-human', reason: `有 ${String(activity.pendingAsks)} 个提问等人回答` };
    }
    const lastItemAt = activity.lastItemAt ?? 0;
    const loopEnd = snapshot.lastLoopEnd;
    if (loopEnd !== undefined && loopEnd.at >= lastItemAt) {
        if (loopEnd.outcome === 'handoff') {
            return { kind: 'awaiting-human', reason: '循环已交还人（handoff）' };
        }
        if (loopEnd.outcome === 'blocked' || loopEnd.outcome === 'exited') {
            const why = loopEnd.reason === undefined || loopEnd.reason === '' ? '' : `：${loopEnd.reason}`;
            return { kind: 'abnormal', reason: `循环停在 ${loopEnd.outcome}${why}` };
        }
    }
    const toCheck = batch.notes.filter((note) => note.state === 'check').length;
    if (toCheck > 0) {
        return { kind: 'awaiting-human', reason: `有 ${String(toCheck)} 条修改要求等人复查收掉` };
    }
    const reqMap = requirementMapOf(requirements);
    const open = batch.requirements.filter((id) => reqMap.get(id)?.status === 'open').length;
    if (approvalMode === 'human' && open === 0 && !view.done) {
        return { kind: 'awaiting-human', reason: '人参与挡：流程推进（advance / assess）等人' };
    }
    const failed = snapshot.delegations.filter(
        (row) => row.status === 'failed' || row.status === 'stopped',
    ).length;
    if (failed > 0) {
        return { kind: 'abnormal', reason: `有 ${String(failed)} 条委派子任务失败 / 停止` };
    }
    const openChildren = snapshot.delegations.filter(
        (row) => row.status === 'creating' || row.status === 'active',
    ).length;
    if (openChildren > 0) {
        return { kind: 'awaiting-child', reason: `等 ${String(openChildren)} 个在办子任务` };
    }
    return { kind: 'no-progress', reason: '无人等、无子在办、无异常，只是没有新进展' };
}

const minutesOf = (ms: number): string => {
    const minutes = Math.round(ms / 60_000);
    return minutes >= 1 ? `${String(minutes)} 分钟` : `${String(Math.round(ms / 1000))} 秒`;
};

const stageTitleOf = (view: BatchFlowView): string => {
    if (view.current === null) return '已走完';
    if (view.assess) return '待评估';
    return view.steps.find((step) => step.id === view.current)?.title ?? view.current;
};

/**
 * 一个任务的纯判定（全部 findings，按稳定顺序）。
 *
 * 注意：这里**不会**产出 advance / skip / reject / assess —— flow-loop 只能报告问题与
 * （在授权与开关内）触发 accept。
 */
export function evaluateTask(input: FlowLoopEvaluateInput): FlowLoopFinding[] {
    const { snapshot, context, now, staleAfterMs } = input;
    const task = snapshot.task;
    if (task.closed) return [];

    const findings: FlowLoopFinding[] = [];
    const taskBase = { taskId: task.id, taskTitle: task.title };

    // 模板失效：任务绑了 flowId，但目录里找不到那条流
    const templateMissing = task.flowId !== null && flowById(context.catalog, task.flowId) === undefined;
    if (templateMissing) {
        findings.push({
            kind: 'template-missing',
            severity: 'warn',
            ...taskBase,
            message:
                `任务「${task.title}」绑定的工作流「${task.flowId}」已不在模板目录里（模板失效）——` +
                '请责任人重选工作流或改回普通需求态（flow-loop 不自动改流 / 选阶段）。',
            detail: `flowId=${task.flowId}`,
        });
    }

    const approvalMode = effectiveApprovalMode(task.approvalMode, { approvalMode: context.approvalMode });

    for (const batch of snapshot.batches) {
        if (batch.closedAt !== null) continue;
        const view = batchFlowView(context.catalog, task.flowId, batch.flow);
        const reqMap = requirementMapOf(snapshot.requirements);
        const openReqs = batch.requirements.filter((id) => reqMap.get(id)?.status === 'open');
        const pendingNotes = batch.notes.filter((note) => note.state !== 'done');
        const eligibility = acceptEligibility({
            batch,
            view,
            requirements: snapshot.requirements,
            approvalMode,
            templateMissing,
        });
        const casToken = batchCasToken(batch, snapshot.requirements);
        const status = batchStatusOf(batch, view, snapshot.requirements);
        const batchBase = { ...taskBase, batchId: batch.id, batchTitle: batch.title };

        // 1) 待评估 / 模板失效（模板失效是任务级，已在上面）→ 通知责任人，不自动选阶段
        if (view.assess) {
            findings.push({
                kind: 'assess-needed',
                severity: 'warn',
                ...batchBase,
                message:
                    `批「${batch.title}」（${batch.id}）待评估：当前阶段已失效（换流 / 模板改版）——` +
                    '请责任人评估并选一个阶段（flow-loop 不自动选阶段）。',
                detail: `current=${view.current ?? ''}`,
            });
        }

        // 2) 遗留未收批：已达收批条件但还没收（含自动挡资格）→ 通知责任人
        if (status === 'awaiting_accept') {
            findings.push({
                kind: 'awaiting-accept',
                severity: 'info',
                ...batchBase,
                message:
                    `批「${batch.title}」（${batch.id}）已达收批条件（需求全 done / 修改要求已收 / flow 走完），` +
                    '还没收批——请责任人验收。',
                eligibility,
                casToken,
                detail: `eligible=${eligibility.eligible ? '1' : '0'};blockers=${eligibility.blockers.join('|')};`,
            });
        }

        // 3) flow 没走完但需求已全 done：需要执行者推进 / 跳过（flow-loop 不推）
        if (!view.assess && view.flow !== null && !view.done && openReqs.length === 0 && pendingNotes.length === 0) {
            findings.push({
                kind: 'flow-incomplete',
                severity: 'info',
                ...batchBase,
                message:
                    `批「${batch.title}」（${batch.id}）需求已全 done，但工作流还停在「${stageTitleOf(view)}」——` +
                    '请执行者推进或跳过（flow-loop 不自动推进 / 跳过 / 打回）。',
                detail: `current=${view.current ?? ''};stage=${stageTitleOf(view)}`,
            });
        }

        // 4) 停滞检测（只针对在办批）→ 生成 blockedBy
        const inProgress = !view.done || openReqs.length > 0;
        if (inProgress && !view.assess && status === 'in_progress') {
            const busy = snapshot.activity.running === true || (snapshot.activity.queued ?? 0) > 0;
            const lastAt = lastProgressAtOf(snapshot, batch);
            const idle = now - lastAt;
            if (!busy && lastAt > 0 && idle >= staleAfterMs) {
                const blockedBy = classifyBlockedBy(snapshot, batch, view, snapshot.requirements, approvalMode);
                findings.push({
                    kind: 'stalled',
                    severity: 'warn',
                    ...batchBase,
                    message: `批「${batch.title}」（${batch.id}）停滞（${minutesOf(idle)}无进展）：${blockedBy.reason}。`,
                    blockedBy,
                    detail: `blockedBy=${blockedBy.kind}`,
                });
            }
        }
    }

    return findings;
}

// ─── 去重 / 指纹 / 通知文案 ───────────────────────────────────────────

/** 同一 finding 的身份（跨扫描稳定）：任务 + 批 + kind */
export function findingKey(finding: FlowLoopFinding): string {
    return `${finding.taskId}:${finding.batchId ?? '-'}:${finding.kind}`;
}

/** 同身份下「内容变了没有」的指纹（变了才重新通知；同指纹冷却期内不重复发） */
export function findingFingerprint(finding: FlowLoopFinding): string {
    const blocked = finding.blockedBy === undefined ? '' : `${finding.blockedBy.kind}:${finding.blockedBy.reason}`;
    const eligibility =
        finding.eligibility === undefined
            ? ''
            : `${finding.eligibility.eligible ? '1' : '0'}:${finding.eligibility.blockers.join('|')}`;
    return [finding.kind, blocked, eligibility, finding.detail ?? ''].join('#');
}

/** 通知正文（给责任人看；统一前缀，便于人一眼认出是监督器发的） */
export function formatFindingText(finding: FlowLoopFinding): string {
    return `【flow-loop】${finding.message}`;
}

// ─── 自动挡前重读（纯函数：组合根 / supervisor 共用）────────────────────

export type FlowLoopAcceptRecheck =
    | { state: 'ok'; casToken: string }
    | { state: 'already-closed' }
    | { state: 'not-found'; reason: string }
    | { state: 'cas-mismatch'; casToken: string; reason: string }
    | { state: 'ineligible'; casToken: string; reason: string };

/**
 * 自动 accept 前的重读判定（「重读账本 + CAS」的纯部分）：
 *   · 重读的 CAS 指纹与发现时不一致 → cas-mismatch（不写；等下一轮扫描重新判定）；
 *   · 重算资格（需求 / 修改要求 / flow 闸 / 审批挡）不过 → ineligible；
 *   · 都过 → ok（action 层落库前还会再比一次 expectedCas）。
 */
export function recheckAccept(input: {
    snapshot: FlowLoopTaskSnapshot;
    context: FlowLoopContextSnapshot;
    batchId: string;
    expectedCas: string;
}): FlowLoopAcceptRecheck {
    const { snapshot, context, batchId, expectedCas } = input;
    const batch = snapshot.batches.find((item) => item.id === batchId);
    if (batch === undefined) return { state: 'not-found', reason: '批不存在' };
    if (batch.closedAt !== null) return { state: 'already-closed' };
    const casToken = batchCasToken(batch, snapshot.requirements);
    if (casToken !== expectedCas) {
        return { state: 'cas-mismatch', casToken, reason: '重读账本与发现时的 CAS 指纹不一致' };
    }
    const view = batchFlowView(context.catalog, snapshot.task.flowId, batch.flow);
    const approvalMode = effectiveApprovalMode(snapshot.task.approvalMode, {
        approvalMode: context.approvalMode,
    });
    const templateMissing =
        snapshot.task.flowId !== null && flowById(context.catalog, snapshot.task.flowId) === undefined;
    const eligibility = acceptEligibility({
        batch,
        view,
        requirements: snapshot.requirements,
        approvalMode,
        templateMissing,
    });
    if (!eligibility.eligible) {
        return { state: 'ineligible', casToken, reason: eligibility.blockers.join('；') };
    }
    return { state: 'ok', casToken };
}
