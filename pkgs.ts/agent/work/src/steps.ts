// steps.ts —— Work 的动态步骤（work_steps）纯规则：类型 / type+data 校验 / 可做判定 / 扫描动作 / 回执匹配。
//
// 2026-12-30（Work #283 试验）：动态步骤是「横向的、需求之外的流程保证」——
//   · 不预定义阶段机 / flow 模板；一条需求随时拆/改/取消 step；
//   · type 只有两种：`do`（本地动作/闸门：做完看 verify + accept_by）与 `wait`（等回执）；
//   · 公共字段同级，type 私有字段进 `data`（严格校验，未知键即错）；
//   · rev 改语义就 ++；request_id = `<workId>:<id>@r<rev>`（旧回执不匹配 → stale）。
//
// 本文件无 IO；持久化在 stepStore.ts（走 `./store` 子路径）。

export const WORK_STEP_TYPES = ['do', 'wait'] as const;
export type WorkStepType = (typeof WORK_STEP_TYPES)[number];

export const WORK_STEP_STATUSES = ['open', 'waiting', 'done', 'cancelled'] as const;
export type WorkStepStatus = (typeof WORK_STEP_STATUSES)[number];

export type WorkStepAcceptBy = 'auto' | 'human';

/** wait.data.retry：重试状态（扫描器唯一状态；attempts = 已通知次数） */
export interface WorkStepRetry {
    attempts: number;
    max: number;
    nextAt?: number;
}

/** do.data（本地动作 / 闸门合一；gate 不再单独分型） */
export interface WorkStepDoData {
    verify?: string;
    acceptBy?: WorkStepAcceptBy;
}

/** wait.data（等回执；to 可以是 bot / 外部参与者） */
export interface WorkStepWaitData {
    to: string;
    expect?: string;
    retry?: WorkStepRetry;
}

export type WorkStepData = WorkStepDoData | WorkStepWaitData;

export interface WorkStepRecord {
    workId: string;
    /** Work 内唯一；可读 slug（如 review / debate-r2） */
    id: string;
    title: string;
    type: WorkStepType;
    status: WorkStepStatus;
    /** 前置 step id 列表（全部 done/cancelled 才可做） */
    after: string[];
    dueAt: number | null;
    /** 定义版本：语义变更 ++；旧回执作 stale */
    rev: number;
    data: WorkStepData;
    createdAt: number;
    updatedAt: number;
}

export interface WorkStepAddInput {
    workId: string;
    id: string;
    title: string;
    type: WorkStepType;
    data?: unknown;
    after?: readonly string[];
    dueAt?: number | null;
}

export interface WorkStepUpdateInput {
    workId: string;
    id: string;
    title?: string;
    data?: unknown;
    after?: readonly string[];
    dueAt?: number | null;
}

export type WorkStepNotifyReason = 'sent' | 'nudge' | 'escalate';

export interface WorkStepNotifyInput {
    workId: string;
    id: string;
    reason: WorkStepNotifyReason;
    actor?: string;
    /** 下一次催办时刻（sent / nudge 用；escalate 清空） */
    nextAt?: number | null;
    /** 事件里的可读备注（如消息 id / 目标） */
    note?: string;
    /** 重试：把 attempts 清零再记这一次通知（escalate ask 选「再试一次」用；只对 nudge 有意义） */
    resetAttempts?: boolean;
}

export interface WorkStepReceiptInput {
    workId: string;
    id: string;
    /** 回执带来的 request_id（应等于当前 rev 派生的那个） */
    requestId: string;
    actor?: string;
    replyTo?: string;
    artifactVersion?: number;
    note?: string;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function assertExactKeys(value: Record<string, unknown>, allowed: readonly string[], where: string): void {
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) {
            throw new Error(`${where} 有未知字段：${key}（只允许 ${allowed.join(' / ')}）`);
        }
    }
}

function nonEmptyString(value: unknown, where: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`${where} 必须是非空字符串`);
    }
    return value;
}

function optionalString(value: unknown, where: string): string | undefined {
    if (value === undefined) return undefined;
    return nonEmptyString(value, where);
}

function assertNonNegativeInt(value: unknown, where: string): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw new Error(`${where} 必须是非负整数`);
    }
    return value;
}

function parseRetry(raw: unknown, where: string): WorkStepRetry {
    if (!isPlainObject(raw)) throw new Error(`${where} 必须是对象`);
    assertExactKeys(raw, ['attempts', 'max', 'nextAt'], where);
    const attempts = assertNonNegativeInt(raw['attempts'], `${where}.attempts`);
    const max = assertNonNegativeInt(raw['max'], `${where}.max`);
    if (max < 1) throw new Error(`${where}.max 必须 ≥ 1`);
    const nextAtRaw = raw['nextAt'];
    let nextAt: number | undefined;
    if (nextAtRaw !== undefined) {
        if (typeof nextAtRaw !== 'number' || !Number.isFinite(nextAtRaw)) {
            throw new Error(`${where}.nextAt 必须是数字时间戳`);
        }
        nextAt = nextAtRaw;
    }
    return { attempts, max, ...(nextAt === undefined ? {} : { nextAt }) };
}

/** notify 后的 retry 状态（store 与 supervisor 预览共用同一份，避免两处算法分叉） */
export function nextWorkStepRetry(
    retry: WorkStepRetry | undefined,
    reason: WorkStepNotifyReason,
    nextAt?: number,
): WorkStepRetry {
    const base = retry ?? { attempts: 0, max: 1 };
    const attempts = reason === 'escalate' ? base.attempts : base.attempts + 1;
    const next = reason === 'escalate' ? undefined : nextAt;
    return next === undefined
        ? { attempts, max: base.max }
        : { attempts, max: base.max, nextAt: next };
}

/** 严格校验 type + data（未知键即错）；返回归一后的 data */
export function parseWorkStepData(type: WorkStepType, raw: unknown): WorkStepData {
    if (raw === undefined) raw = {};
    if (!isPlainObject(raw)) throw new Error('step.data 必须是对象');
    if (type === 'do') {
        assertExactKeys(raw, ['verify', 'acceptBy'], 'do.data');
        const verify = optionalString(raw['verify'], 'do.data.verify');
        const acceptByRaw = raw['acceptBy'];
        let acceptBy: WorkStepAcceptBy | undefined;
        if (acceptByRaw !== undefined) {
            if (acceptByRaw !== 'auto' && acceptByRaw !== 'human') {
                throw new Error('do.data.acceptBy 只能是 auto / human');
            }
            acceptBy = acceptByRaw;
        }
        return {
            ...(verify === undefined ? {} : { verify }),
            ...(acceptBy === undefined ? {} : { acceptBy }),
        };
    }
    if (type === 'wait') {
        assertExactKeys(raw, ['to', 'expect', 'retry'], 'wait.data');
        const to = nonEmptyString(raw['to'], 'wait.data.to');
        const expect = optionalString(raw['expect'], 'wait.data.expect');
        const retry = raw['retry'] === undefined ? undefined : parseRetry(raw['retry'], 'wait.data.retry');
        return {
            to,
            ...(expect === undefined ? {} : { expect }),
            ...(retry === undefined ? {} : { retry }),
        };
    }
    throw new Error(`step.type 不合法：${String(type)}（只允许 ${WORK_STEP_TYPES.join(' / ')}）`);
}

/** step id：可读 slug（小写字母/数字/短横/下划线；Work 内唯一） */
export function validateWorkStepId(id: string): string {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(id)) {
        throw new Error(`step id 不合法：${id}（可读 slug，字母数字/短横/下划线，≤64 字）`);
    }
    return id;
}

/** 请求幂等键：`<workId>:<stepId>@r<rev>`（改 rev 后旧回执对不上） */
export function requestIdOf(step: Pick<WorkStepRecord, 'workId' | 'id' | 'rev'>): string {
    return `${step.workId}:${step.id}@r${step.rev}`;
}

/** after 是否满足：所有前置 step 都存在且 done/cancelled（未知前置 = 不满足） */
export function isAfterSatisfied(
    step: Pick<WorkStepRecord, 'after'>,
    byId: ReadonlyMap<string, WorkStepRecord> | Readonly<Record<string, WorkStepRecord>>,
): boolean {
    const get = (id: string): WorkStepRecord | undefined =>
        byId instanceof Map ? byId.get(id) : (byId as Readonly<Record<string, WorkStepRecord>>)[id];
    return step.after.every((dep) => {
        const target = get(dep);
        return target !== undefined && (target.status === 'done' || target.status === 'cancelled');
    });
}

/** 把 `id → after` 放进当前步骤图后是否成环（未知前置不参与图，保持「未知前置 = 不放行」） */
export function hasAfterCycle(
    id: string,
    after: readonly string[],
    steps: readonly WorkStepRecord[],
): boolean {
    const graph = new Map<string, readonly string[]>();
    for (const step of steps) {
        if (step.id !== id) graph.set(step.id, step.after);
    }
    graph.set(id, after);
    const visit = (node: string, stack: Set<string>): boolean => {
        if (stack.has(node)) return true;
        stack.add(node);
        for (const dep of graph.get(node) ?? []) {
            if (!graph.has(dep)) continue;
            if (visit(dep, stack)) return true;
        }
        stack.delete(node);
        return false;
    };
    return visit(id, new Set());
}

/** 可做：open 且 after 满足 */
export function canStartStep(
    step: WorkStepRecord,
    byId: ReadonlyMap<string, WorkStepRecord> | Readonly<Record<string, WorkStepRecord>>,
): boolean {
    return step.status === 'open' && isAfterSatisfied(step, byId);
}

/** 是否仍在挡归档（open / waiting） */
export function isStepBlockingWork(step: Pick<WorkStepRecord, 'status'>): boolean {
    return step.status === 'open' || step.status === 'waiting';
}

export type WorkStepScanAction = 'none' | 'nudge' | 'escalate';

export interface WorkStepScanHit {
    step: WorkStepRecord;
    action: Exclude<WorkStepScanAction, 'none'>;
}

/**
 * 扫描器对一条 step 的下一步动作（纯函数）：
 *   · 先看 **open + dueAt 到期** → escalate（「说好要做，但一直没开始 / 没发出」；do 与 wait 都管）；
 *     （open 的重复 escalate 由持久层按事件抑制，见 stepStore.scanWorkSteps）
 *   · 再看 wait + waiting + retry 到期：attempts >= max → escalate（升级清 nextAt、不刷屏）；attempts < max → nudge。
 */
export function stepScanAction(step: WorkStepRecord, now: number): WorkStepScanAction {
    if (step.status === 'open') {
        return step.dueAt !== null && now >= step.dueAt ? 'escalate' : 'none';
    }
    if (step.type !== 'wait' || step.status !== 'waiting') return 'none';
    const retry = (step.data as WorkStepWaitData).retry;
    if (retry === undefined || retry.nextAt === undefined) return 'none';
    if (now < retry.nextAt) return 'none';
    return retry.attempts >= retry.max ? 'escalate' : 'nudge';
}

/** 回执是否匹配当前这一步（request_id 必须对得上当前 rev，且还在等回执） */
export function receiptMatchesStep(step: WorkStepRecord, requestId: string): boolean {
    return step.status === 'waiting' && requestId === requestIdOf(step);
}
