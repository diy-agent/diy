// stepSupervisor.ts —— work_steps 的扫描器（纯编排：读台账 + 落通知记录 + 调真实通知端口）。
//
// 不做 IO（通知怎么发 / ask 怎么建都由宿主端口实现）：
//   · 扫描 = deps.store.scanWorkSteps(now)（steps.ts 的 stepScanAction 纯函数决定的）；
//   · 对每个命中：先 store.notifyWorkStep（nudge 反向 attempts+1 并写下一催办时间；escalate 清 nextAt），
//     再调 notifier.nudge / notifier.escalate（宿主真发消息 / 建 ask 人）；
//   · 失败只记 errors / log，不中断其余步骤（下一轮扫描还会重新命中：state 已推进则会自然跳过）。

import type { WorkStepNotifyInput, WorkStepRecord, WorkStepScanHit } from './steps.js';

export interface WorkStepSupervisorStore {
    scanWorkSteps(now?: number): WorkStepScanHit[] | Promise<WorkStepScanHit[]>;
    notifyWorkStep(input: WorkStepNotifyInput): WorkStepRecord | Promise<WorkStepRecord>;
}

export interface WorkStepSupervisorNotifyInput {
    step: WorkStepRecord;
    previous: WorkStepRecord;
    now: number;
}

export interface WorkStepSupervisorNotifier {
    nudge(input: WorkStepSupervisorNotifyInput): void | Promise<void>;
    escalate(input: WorkStepSupervisorNotifyInput): void | Promise<void>;
}

export interface WorkStepSupervisorDeps {
    store: WorkStepSupervisorStore;
    notifier: WorkStepSupervisorNotifier;
    now?: () => number;
    /** nudge 后下一次再催的间隔（默认 5 分钟；第二次到期仍没回 → escalate） */
    retryDelayMs?: number;
    log?: (entry: { level: 'info' | 'warn'; text: string; data?: Record<string, unknown> }) => void;
}

export interface WorkStepSupervisorApplied {
    workId: string;
    stepId: string;
    action: 'nudge' | 'escalate';
}

export interface WorkStepSupervisorError {
    workId: string;
    stepId: string;
    action: 'nudge' | 'escalate';
    message: string;
}

export interface WorkStepSupervisorScanResult {
    at: number;
    hits: number;
    applied: WorkStepSupervisorApplied[];
    errors: WorkStepSupervisorError[];
}

export const DEFAULT_STEP_RETRY_DELAY_MS = 5 * 60_000;

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export function createWorkStepSupervisor(deps: WorkStepSupervisorDeps) {
    const now = deps.now ?? ((): number => Date.now());
    const retryDelayMs = deps.retryDelayMs ?? DEFAULT_STEP_RETRY_DELAY_MS;
    const log = deps.log ?? ((): void => undefined);

    return {
        async scan(at?: number): Promise<WorkStepSupervisorScanResult> {
            const time = at ?? now();
            const hits = await deps.store.scanWorkSteps(time);
            const applied: WorkStepSupervisorApplied[] = [];
            const errors: WorkStepSupervisorError[] = [];
            for (const hit of hits) {
                const { step, action } = hit;
                try {
                    const nextAt = action === 'nudge' ? time + retryDelayMs : undefined;
                    const updated = await deps.store.notifyWorkStep({
                        workId: step.workId,
                        id: step.id,
                        reason: action,
                        actor: 'system',
                        ...(nextAt === undefined ? {} : { nextAt }),
                        note: `work-steps supervisor: ${action}`,
                    });
                    await deps.notifier[action]({ step: updated, previous: step, now: time });
                    applied.push({ workId: step.workId, stepId: step.id, action });
                } catch (error) {
                    const message = messageOf(error);
                    errors.push({ workId: step.workId, stepId: step.id, action, message });
                    log({
                        level: 'warn',
                        text: `work-steps supervisor ${action} 失败：${message}`,
                        data: { workId: step.workId, stepId: step.id, action },
                    });
                }
            }
            return { at: time, hits: hits.length, applied, errors };
        },
    };
}

export type WorkStepSupervisor = ReturnType<typeof createWorkStepSupervisor>;
