// supervisor.ts —— flow-loop 监督器：事件驱动为主 + 定时扫描兜底 + 去重 / 抑制 + 授权内自动挡。
//
// 边界（Codex Q3）：
//   · 只做三件事：① 停滞检测 + blockedBy（rules.evaluateTask）；② 待评估 / 模板失效 / 遗留未收批
//     → 通知责任人；③ 自动挡（独立开关 + 非只读）满足条件时触发 accept（重读 + 授权 + CAS + 幂等）。
//   · **不做** advance / skip / reject / assess（规则就不产出这些动作）。
//   · 读账本走注入的 FlowLoopReaderPort；通知 / 授权 / 动作都是可选端口 —— 缺任何一个都不越权
//     （宁可只读，不猜）。
//   · 默认自动挡开启（readonly=false, autoAccept=true，bot 代驾）；readonly=true 是主动关闭：只检测 + 记录在 status 里，不通知、不写账。

import {
    evaluateTask,
    findingFingerprint,
    findingKey,
    formatFindingText,
    normalizeFlowLoopSettings,
    recheckAccept,
    recheckClose,
    type FlowLoopContextSnapshot,
    type FlowLoopFinding,
    type FlowLoopFindingKind,
    type FlowLoopSettings,
    type FlowLoopTaskSnapshot,
} from './rules.js';

/** 外部推给监督器的触发（事件 / 账本 / 审批 / 模板 / 定时 / 手动） */
export interface FlowLoopTrigger {
    kind: 'startup' | 'timer' | 'event' | 'ledger' | 'approval' | 'template' | 'manual';
    /** 事件相关任务（只作记录；扫描仍按 reader.listTaskIds 全量） */
    taskId?: string;
    detail?: string;
}

/** 读端口（组合根实现）：列出监督范围 / 读一个任务的纯快照 / 读全局上下文 */
export interface FlowLoopReaderPort {
    listTaskIds(): Promise<readonly string[]>;
    readTask(taskId: string): Promise<FlowLoopTaskSnapshot | undefined>;
    readContext(): Promise<FlowLoopContextSnapshot>;
}

/** 通知通道（组合根实现：复用现有 post_message / 房间时间线 / notices 任一最小路径） */
export interface FlowLoopNotifierPort {
    notify(input: {
        finding: FlowLoopFinding;
        text: string;
        settings: FlowLoopSettings;
    }): void | Promise<void>;
}

/** 授权检查（组合根实现）：自动挡只在授权内动作（审批挡 / 任务未关 / 开关仍开…） */
export interface FlowLoopAuthorizationPort {
    allowAccept(input: { finding: FlowLoopFinding; fresh: FlowLoopTaskSnapshot }): boolean | Promise<boolean>;
    /** Work 级归档授权（可选；不给时退回 allowAccept） */
    allowClose?(input: { finding: FlowLoopFinding; fresh: FlowLoopTaskSnapshot }): boolean | Promise<boolean>;
}

export type FlowLoopAcceptOutcomeState =
    | 'accepted'
    | 'already-closed'
    | 'cas-mismatch'
    | 'ineligible'
    | 'unauthorized'
    | 'error';

export type FlowLoopCloseOutcomeState =
    | 'closed-work'
    | 'already-closed'
    | 'cas-mismatch'
    | 'ineligible'
    | 'unauthorized'
    | 'error';

export interface FlowLoopAcceptOutcome {
    state: FlowLoopAcceptOutcomeState;
    reason?: string;
    /** state=accepted 时：被关掉的WorkItem id */
    closed?: string[];
}

export interface FlowLoopCloseOutcome {
    state: FlowLoopCloseOutcomeState;
    reason?: string;
}

/** 动作端口（组合根实现；只在 settings 允许且资格 + 授权 + CAS 都过时才被调用） */
export interface FlowLoopActionPort {
    /** 组合根在内部**再重读一次**并对 expectedCas 做 CAS 比对后才落 store.acceptDoneWorkItems */
    accept(input: {
        taskId: string;
        expectedCas: string;
        finding: FlowLoopFinding;
    }): Promise<FlowLoopAcceptOutcome>;
    /** Work 级归档：同样重读 + CAS 后落账（close Work：status=closed + closedAt） */
    close?(input: {
        taskId: string;
        expectedCas: string;
        finding: FlowLoopFinding;
    }): Promise<FlowLoopCloseOutcome>;
}

/** 事件源端口（可选）：start() 时订阅，stop() 时退订；回调里推一条 trigger */
export interface FlowLoopEventSourcePort {
    onTrigger(listener: (trigger: FlowLoopTrigger) => void): () => void;
}

export interface FlowLoopSupervisorDeps {
    reader: FlowLoopReaderPort;
    /** 现取配置（原始值即可；内部 normalizeFlowLoopSettings 归一） */
    settings: () => unknown;
    notifier?: FlowLoopNotifierPort;
    authorization?: FlowLoopAuthorizationPort;
    actions?: FlowLoopActionPort;
    /** 事件源（如 subagent 生命周期事件 / 账本变化）——可选 */
    sources?: readonly FlowLoopEventSourcePort[];
    now?: () => number;
    /** 事件触发后的去抖合并（毫秒；缺省 100） */
    debounceMs?: number;
    /** 自动挡同一 CAS 出错后的重试冷却（毫秒；缺省 60_000） */
    retryCooldownMs?: number;
    log?: (entry: { level: 'info' | 'warn'; text: string; data?: Record<string, unknown> }) => void;
}

export interface FlowLoopNotifiedRecord {
    key: string;
    fingerprint: string;
    kind: FlowLoopFindingKind;
    taskId: string;
}

export interface FlowLoopActionResult {
    taskId: string;
    casToken: string;
    action: 'accept' | 'close';
    state: FlowLoopAcceptOutcomeState | FlowLoopCloseOutcomeState | 'skipped';
    reason?: string;
    at: number;
}

export interface FlowLoopScanResult {
    at: number;
    trigger: FlowLoopTrigger;
    settings: FlowLoopSettings;
    tasksScanned: number;
    findings: FlowLoopFinding[];
    notified: FlowLoopNotifiedRecord[];
    suppressedNotifications: number;
    actions: FlowLoopActionResult[];
    errors: Array<{ taskId?: string; message: string }>;
}

export interface FlowLoopStatus {
    started: boolean;
    settings: FlowLoopSettings;
    scanCount: number;
    lastScanAt: number | null;
    lastTrigger: FlowLoopTrigger | null;
    pendingTriggers: number;
    /** 最近一次扫描的 findings */
    findings: FlowLoopFinding[];
    /** 最近的动作结果（新的在后；最多保留 50 条） */
    recentActions: FlowLoopActionResult[];
    lastError?: string;
}

export interface FlowLoopSupervisor {
    /** 订阅事件源 + 定时器 + 启动扫描（幂等） */
    start(): void;
    /** 退订 + 清定时器（幂等） */
    stop(): void;
    /** 推一个触发（去抖合并后跑到下一次 scan） */
    trigger(trigger: FlowLoopTrigger): void;
    /** 立刻跑一次扫描（测试 / RPC 手动触发用）；串行排队，不会并发扫 */
    scan(trigger?: FlowLoopTrigger): Promise<FlowLoopScanResult>;
    status(): FlowLoopStatus;
}

const WINDOW_ACTIONS = 50;

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export function createFlowLoopSupervisor(deps: FlowLoopSupervisorDeps): FlowLoopSupervisor {
    const now = deps.now ?? ((): number => Date.now());
    const debounceMs = deps.debounceMs ?? 100;
    const retryCooldownMs = deps.retryCooldownMs ?? 60_000;
    const log = deps.log ?? ((): void => undefined);

    let started = false;
    const unsubscribe: Array<() => void> = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let interval: ReturnType<typeof setInterval> | undefined;
    let pendingTrigger: FlowLoopTrigger | undefined;
    let pendingCount = 0;
    let chain: Promise<unknown> = Promise.resolve();

    let scanCount = 0;
    let lastScanAt: number | null = null;
    let lastTrigger: FlowLoopTrigger | null = null;
    let lastFindings: FlowLoopFinding[] = [];
    let lastError: string | undefined;
    const recentActions: FlowLoopActionResult[] = [];

    /** 通知去重：key → 上次通知的指纹与时刻（同指纹冷却期内不重复发） */
    const lastNotified = new Map<string, { fingerprint: string; at: number }>();
    /**
     * 自动挡的决定记录：`taskId:casToken` → 上次结果与时刻。
     * 同一 CAS 一旦落过决定（accepted / cas-mismatch / ineligible / unauthorized / already-closed）
     * 不再重复动作；error 只在冷却后重试。**CAS 指纹变了 = 账本变了 = 新的一次判定**。
     */
    const acceptDecisions = new Map<string, { state: FlowLoopAcceptOutcomeState; at: number }>();
    /** Work 级归档的决定记录（同 acceptDecisions 的幂等口径） */
    const closeDecisions = new Map<string, { state: FlowLoopCloseOutcomeState; at: number }>();

    const recordAction = (action: FlowLoopActionResult): void => {
        recentActions.push(action);
        if (recentActions.length > WINDOW_ACTIONS) recentActions.splice(0, recentActions.length - WINDOW_ACTIONS);
    };

    const settingsOf = (): FlowLoopSettings => normalizeFlowLoopSettings(deps.settings());

    /** 自动挡尝试（重读账本 + 纯判据复核 + 授权检查 + 动作端口 CAS） */
    const maybeAutoAccept = async (
        finding: FlowLoopFinding,
        context: FlowLoopContextSnapshot,
        settings: FlowLoopSettings,
        at: number,
        errors: Array<{ taskId?: string; message: string }>,
    ): Promise<FlowLoopActionResult | undefined> => {
        if (finding.kind !== 'awaiting-accept') return undefined;
        if (finding.eligibility?.eligible !== true) return undefined;
        if (settings.readonly || !settings.autoAccept) return undefined;

        const taskId = finding.taskId;
        const casToken = finding.casToken ?? '';
        const casKey = `${taskId}:${casToken}`;
        const previous = acceptDecisions.get(casKey);
        if (previous !== undefined && !(previous.state === 'error' && at - previous.at >= retryCooldownMs)) {
            const skipped: FlowLoopActionResult = {
                taskId,
                casToken,
                action: 'accept',
                state: 'skipped',
                reason: `同一 CAS 已决定过（${previous.state}），不重复动作`,
                at,
            };
            recordAction(skipped);
            return skipped;
        }

        const finish = (
            state: FlowLoopAcceptOutcomeState | 'skipped',
            reason?: string,
            closed?: string[],
        ): FlowLoopActionResult => {
            acceptDecisions.set(casKey, { state: state === 'skipped' ? 'ineligible' : state, at });
            const action: FlowLoopActionResult = {
                taskId,
                casToken,
                action: 'accept',
                state,
                ...(reason === undefined || reason === '' ? {} : { reason }),
                at,
            };
            recordAction(action);
            log({
                level: state === 'accepted' ? 'info' : 'warn',
                text:
                    state === 'accepted'
                        ? `flow-loop 自动挡验收：${taskId}（收掉 ${String(closed?.length ?? 0)} 条 done WorkItem）`
                        : `flow-loop 自动挡未执行（${state}）：${taskId}${reason === undefined ? '' : ` —— ${reason}`}`,
                data: { taskId, casKey, ...(closed === undefined ? {} : { closed }) },
            });
            return action;
        };

        if (deps.actions === undefined) return finish('skipped', '未装配动作端口');
        if (deps.authorization === undefined) return finish('unauthorized', '未装配授权端口（宁可不动作）');

        // 重读账本（fresh）：组合根读端口现读；与发现时 CAS 不一致 → 不写
        let fresh: FlowLoopTaskSnapshot | undefined;
        try {
            fresh = await deps.reader.readTask(taskId);
        } catch (cause) {
            const message = messageOf(cause);
            errors.push({ taskId, message });
            return finish('error', message);
        }
        if (fresh === undefined) return finish('ineligible', '任务已不存在');
        const recheck = recheckAccept({ snapshot: fresh, context, expectedCas: casToken });
        if (recheck.state === 'already-closed') return finish('already-closed');
        if (recheck.state === 'cas-mismatch') return finish('cas-mismatch', recheck.reason);
        if (recheck.state === 'ineligible') return finish('ineligible', recheck.reason);

        // 授权检查
        let allowed = false;
        try {
            allowed = await deps.authorization.allowAccept({ finding, fresh });
        } catch (cause) {
            const message = messageOf(cause);
            errors.push({ taskId, message });
            return finish('error', `授权检查异常：${message}`);
        }
        if (!allowed) return finish('unauthorized', '授权检查未通过');

        // 动作（组合根内部还会再重读 + CAS 后再落 store.acceptDoneWorkItems）
        try {
            const outcome = await deps.actions.accept({
                taskId,
                expectedCas: recheck.casToken,
                finding,
            });
            return finish(outcome.state, outcome.reason, outcome.closed);
        } catch (cause) {
            const message = messageOf(cause);
            errors.push({ taskId, message });
            return finish('error', message);
        }
    };

    /** 自动挡归档 Work（同 maybeAutoAccept 的重读 + 授权 + CAS + 幂等） */
    const maybeAutoClose = async (
        finding: FlowLoopFinding,
        context: FlowLoopContextSnapshot,
        settings: FlowLoopSettings,
        at: number,
        errors: Array<{ taskId?: string; message: string }>,
    ): Promise<FlowLoopActionResult | undefined> => {
        if (finding.kind !== 'work-complete') return undefined;
        if (finding.eligibility?.eligible !== true) return undefined;
        if (settings.readonly || !settings.autoAccept) return undefined;

        const taskId = finding.taskId;
        const casToken = finding.casToken ?? '';
        const casKey = `${taskId}:${casToken}`;
        const previous = closeDecisions.get(casKey);
        if (previous !== undefined && !(previous.state === 'error' && at - previous.at >= retryCooldownMs)) {
            const skipped: FlowLoopActionResult = {
                taskId,
                casToken,
                action: 'close',
                state: 'skipped',
                reason: `同一 CAS 已决定过（${previous.state}），不重复动作`,
                at,
            };
            recordAction(skipped);
            return skipped;
        }

        const finish = (
            state: FlowLoopCloseOutcomeState | 'skipped',
            reason?: string,
        ): FlowLoopActionResult => {
            closeDecisions.set(casKey, { state: state === 'skipped' ? 'ineligible' : state, at });
            const action: FlowLoopActionResult = {
                taskId,
                casToken,
                action: 'close',
                state,
                ...(reason === undefined || reason === '' ? {} : { reason }),
                at,
            };
            recordAction(action);
            log({
                level: state === 'closed-work' ? 'info' : 'warn',
                text:
                    state === 'closed-work'
                        ? `flow-loop 自动挡归档：${taskId}`
                        : `flow-loop 自动挡归档未执行（${state}）：${taskId}${reason === undefined ? '' : ` —— ${reason}`}`,
                data: { taskId, casKey },
            });
            return action;
        };

        if (deps.actions?.close === undefined) return finish('skipped', '未装配归档动作端口');
        if (deps.authorization === undefined) return finish('unauthorized', '未装配授权端口（宁可不动作）');

        let fresh: FlowLoopTaskSnapshot | undefined;
        try {
            fresh = await deps.reader.readTask(taskId);
        } catch (cause) {
            const message = messageOf(cause);
            errors.push({ taskId, message });
            return finish('error', message);
        }
        if (fresh === undefined) return finish('ineligible', '任务已不存在');
        const recheck = recheckClose({ snapshot: fresh, context, expectedCas: casToken });
        if (recheck.state === 'already-closed') return finish('already-closed');
        if (recheck.state === 'cas-mismatch') return finish('cas-mismatch', recheck.reason);
        if (recheck.state === 'ineligible') return finish('ineligible', recheck.reason);

        let allowed = false;
        try {
            const allow = deps.authorization.allowClose ?? deps.authorization.allowAccept;
            allowed = await allow({ finding, fresh });
        } catch (cause) {
            const message = messageOf(cause);
            errors.push({ taskId, message });
            return finish('error', `授权检查异常：${message}`);
        }
        if (!allowed) return finish('unauthorized', '授权检查未通过');

        try {
            const outcome = await deps.actions.close({
                taskId,
                expectedCas: recheck.casToken,
                finding,
            });
            return finish(outcome.state, outcome.reason);
        } catch (cause) {
            const message = messageOf(cause);
            errors.push({ taskId, message });
            return finish('error', message);
        }
    };

    const doScan = async (trigger: FlowLoopTrigger): Promise<FlowLoopScanResult> => {
        const at = now();
        const settings = settingsOf();
        const findings: FlowLoopFinding[] = [];
        const notified: FlowLoopNotifiedRecord[] = [];
        const actions: FlowLoopActionResult[] = [];
        const errors: Array<{ taskId?: string; message: string }> = [];
        let suppressedNotifications = 0;
        let tasksScanned = 0;

        let context: FlowLoopContextSnapshot;
        let taskIds: readonly string[];
        try {
            context = await deps.reader.readContext();
            taskIds = await deps.reader.listTaskIds();
        } catch (cause) {
            const message = messageOf(cause);
            lastError = message;
            errors.push({ message });
            const result: FlowLoopScanResult = {
                at,
                trigger,
                settings,
                tasksScanned: 0,
                findings: [],
                notified: [],
                suppressedNotifications: 0,
                actions: [],
                errors,
            };
            scanCount += 1;
            lastScanAt = at;
            lastTrigger = trigger;
            return result;
        }

        const seenKeys = new Set<string>();
        for (const taskId of taskIds) {
            let snapshot: FlowLoopTaskSnapshot | undefined;
            try {
                snapshot = await deps.reader.readTask(taskId);
            } catch (cause) {
                errors.push({ taskId, message: messageOf(cause) });
                continue;
            }
            if (snapshot === undefined) continue;
            tasksScanned += 1;

            let taskFindings: FlowLoopFinding[];
            try {
                taskFindings = evaluateTask({ snapshot, context, now: at, staleAfterMs: settings.staleAfterMs });
            } catch (cause) {
                errors.push({ taskId, message: messageOf(cause) });
                continue;
            }

            for (const finding of taskFindings) {
                findings.push(finding);
                const key = findingKey(finding);
                seenKeys.add(key);
                const fingerprint = findingFingerprint(finding);

                // 通知责任人（只读模式不发）
                if (settings.notify && !settings.readonly && deps.notifier !== undefined) {
                    const previous = lastNotified.get(key);
                    const suppressed =
                        previous !== undefined &&
                        previous.fingerprint === fingerprint &&
                        at - previous.at < settings.notifyCooldownMs;
                    if (suppressed) {
                        suppressedNotifications += 1;
                    } else {
                        try {
                            await deps.notifier.notify({
                                finding,
                                text: formatFindingText(finding),
                                settings,
                            });
                            lastNotified.set(key, { fingerprint, at });
                            notified.push({
                                key,
                                fingerprint,
                                kind: finding.kind,
                                taskId: finding.taskId,
                            });
                        } catch (cause) {
                            errors.push({ taskId, message: `通知失败：${messageOf(cause)}` });
                        }
                    }
                }

                // 自动挡 accept / close（独立开关 + 非只读）
                if (finding.kind === 'awaiting-accept') {
                    const action = await maybeAutoAccept(finding, context, settings, at, errors);
                    if (action !== undefined) actions.push(action);
                }
                if (finding.kind === 'work-complete') {
                    const action = await maybeAutoClose(finding, context, settings, at, errors);
                    if (action !== undefined) actions.push(action);
                }
            }
        }

        // 已消失的 finding 从通知去重表里摘掉（再次出现时算新事，要通知）
        // （Map 迭代时删除当前键是安全的）
        for (const key of lastNotified.keys()) {
            if (!seenKeys.has(key)) lastNotified.delete(key);
        }

        const result: FlowLoopScanResult = {
            at,
            trigger,
            settings,
            tasksScanned,
            findings,
            notified,
            suppressedNotifications,
            actions,
            errors,
        };
        scanCount += 1;
        lastScanAt = at;
        lastTrigger = trigger;
        lastFindings = findings;
        lastError = errors.length === 0 ? undefined : (errors[0]?.message ?? undefined);
        return result;
    };

    /** 串行排队：同一时刻只跑一个扫描；新触发的扫描排在后面（不与在跑的重叠） */
    const enqueue = (trigger: FlowLoopTrigger): Promise<FlowLoopScanResult> => {
        const run = chain.then(() => doScan(trigger));
        chain = run.catch((): undefined => undefined);
        return run;
    };

    const flushPending = (): void => {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
        if (pendingTrigger === undefined) return;
        const trigger = pendingTrigger;
        pendingTrigger = undefined;
        pendingCount = 0;
        void enqueue(trigger).catch((cause: unknown) => {
            lastError = messageOf(cause);
            log({ level: 'warn', text: `flow-loop 扫描异常：${messageOf(cause)}` });
        });
    };

    const supervisor: FlowLoopSupervisor = {
        start: () => {
            if (started) return;
            started = true;
            for (const source of deps.sources ?? []) {
                unsubscribe.push(source.onTrigger((trigger) => supervisor.trigger(trigger)));
            }
            const current = settingsOf();
            if (current.scanIntervalMs > 0) {
                interval = setInterval(() => supervisor.trigger({ kind: 'timer' }), current.scanIntervalMs);
                (interval as { unref?: () => void }).unref?.();
            }
            // 启动恢复：立刻扫一次（只读模式下只记录）
            void enqueue({ kind: 'startup' }).catch((cause: unknown) => {
                lastError = messageOf(cause);
            });
        },

        stop: () => {
            if (!started) return;
            started = false;
            for (const fn of unsubscribe.splice(0)) fn();
            if (timer !== undefined) {
                clearTimeout(timer);
                timer = undefined;
            }
            if (interval !== undefined) {
                clearInterval(interval);
                interval = undefined;
            }
            pendingTrigger = undefined;
            pendingCount = 0;
        },

        trigger: (trigger) => {
            pendingCount += 1;
            if (pendingTrigger === undefined) pendingTrigger = trigger;
            if (timer !== undefined) return;
            timer = setTimeout(flushPending, debounceMs);
            (timer as { unref?: () => void }).unref?.();
        },

        scan: (trigger) => enqueue(trigger ?? { kind: 'manual' }),

        status: () => ({
            started,
            settings: settingsOf(),
            scanCount,
            lastScanAt,
            lastTrigger,
            pendingTriggers: pendingCount,
            findings: lastFindings.map((finding) => ({ ...finding })),
            recentActions: recentActions.map((action) => ({ ...action })),
            ...(lastError === undefined ? {} : { lastError }),
        }),
    };

    return supervisor;
}
