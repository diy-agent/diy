// stepSupervisor.ts —— work_steps 的扫描器（纯编排：读台账 + 落通知记录 + 调真实通知端口）。
//
// 不做 IO（通知怎么发 / ask 怎么建都由宿主端口实现）：
//   · 扫描 = deps.store.scanWorkSteps(now)（steps.ts 的 stepScanAction 纯函数决定的）；
//   · 对每个命中：先调 notifier.nudge / notifier.escalate（宿主真发消息 / 建 ask 人），
//     **成功后再** store.notifyWorkStep（nudge 推进 attempts+1 并写下一催办时间；escalate 清 nextAt）；
//   · notifier 失败不推进状态：下一轮扫描会重新命中（尤其 escalate 不会静默丢）；
//     若 notifier 成功而 store 写失败，下一轮可能重复通知（at-least-once，可接受）。

import {
    nextWorkStepRetry,
    type WorkStepNotifyInput,
    type WorkStepRecord,
    type WorkStepScanHit,
    type WorkStepWaitData,
} from './steps.js';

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
                    // 先算好「预览态」给 notifier（与 store.notifyWorkStep 同一份 retry 算法）；
                    // notifier 成功后才落 notifyWorkStep —— 失败不推进状态，下轮可重试。
                    // do 步骤没有 waiting / retry（只可能是 open + dueAt 过期 → escalate）：预览保持原样
                    const preview: WorkStepRecord =
                        step.type === 'wait'
                            ? (() => {
                                  const waitData = step.data as WorkStepWaitData;
                                  const previewRetry = nextWorkStepRetry(waitData.retry, action, nextAt);
                                  return {
                                      ...step,
                                      status: 'waiting',
                                      data: { ...waitData, retry: previewRetry },
                                      updatedAt: time,
                                  };
                              })()
                            : { ...step };
                    await deps.notifier[action]({ step: preview, previous: step, now: time });
                    await deps.store.notifyWorkStep({
                        workId: step.workId,
                        id: step.id,
                        reason: action,
                        actor: 'system',
                        ...(nextAt === undefined ? {} : { nextAt }),
                        note: `work-steps supervisor: ${action}`,
                    });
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
