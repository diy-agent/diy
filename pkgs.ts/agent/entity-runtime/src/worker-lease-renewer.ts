// worker-lease-renewer.ts —— worker 租约的宿主自动续租（#259 u1 / u2）。
//
// 为什么要有（2026-12-29 用户拍板「全做」）：租约 TTL 10 分钟；单次 LLM 请求 / 一条 bash
// （全量测试 / build / 读库）常超过 10 分钟，期间模型根本调不了 worker_lease_heartbeat。
// 以前靠模型自觉 → 忘调就过期 → 过期后 heartbeat / write 都被拒、重新 acquire 又丢上下文。
//
// 口径：
//   · 只要 worker 会话还在跑（turn.start / 每次 step / 工具调用 / chat 等事件），宿主替它续租；
//     事件驱动（节流）+ 在跑时每 60s 兜底定时。
//   · 进程活着且在干活，租约就一定 active；过期只表示宿主真不在了。
//   · 心跳不广播 lease.changed（别刷 UI），fencing token 不变。
//   · 失联（expired）但未被接管 / 未被回收的租约可续回 active（store.heartbeat 的口径）。

export interface WorkerLeaseRenewerLease {
    id: string;
    fencingToken: number;
    status: string;
}

export interface WorkerLeaseRenewerDeps {
    /** worker 的 Session（chat id，1:1 该租约） */
    sessionId: string;
    leaseOfSession: (sessionId: string) => WorkerLeaseRenewerLease | undefined | Promise<WorkerLeaseRenewerLease | undefined>;
    heartbeat: (input: { leaseId: string; token: number }) => unknown | Promise<unknown>;
    now?: () => number;
    /** 事件驱动续租的最小间隔（同一窗口里多次事件只续一次；缺省 30s） */
    eventIntervalMs?: number;
    /** 在跑时的兜底续租周期（缺省 60s） */
    runningIntervalMs?: number;
}

export interface WorkerLeaseRenewer {
    /** 会话有事件（turn.start / step / 工具 / chat 等）：节流后触发一次续租 */
    noteActivity: () => void;
    /** 会话开始跑一轮：开兜底定时 */
    startRunning: () => void;
    /** 这一轮收尾：停兜底定时 */
    stopRunning: () => void;
    /** 立刻续一次（不等节流；恢复流程 / 测试用） */
    renewNow: () => Promise<void>;
    /** 容器销毁：停定时、不再续 */
    dispose: () => void;
}

export const WORKER_LEASE_EVENT_RENEW_INTERVAL_MS = 30_000;
export const WORKER_LEASE_RUNNING_RENEW_INTERVAL_MS = 60_000;

/** 这些错误说明这张租约已经不能续了（被回收 / 被接管 / 已释放 / 已被取代）—— 停掉定时，别再刷写 */
function isTerminalRenewError(error: unknown): boolean {
    const cause = (error as { cause?: { code?: unknown } } | null | undefined)?.cause;
    const code = typeof cause?.code === 'string' ? cause.code : '';
    return (
        code === 'worker-lease/revoked' ||
        code === 'worker-lease/not-active' ||
        code === 'worker-lease/taken-over' ||
        code === 'worker-lease/token-mismatch' ||
        code === 'worker-lease/not-found'
    );
}

export function createWorkerLeaseRenewer(deps: WorkerLeaseRenewerDeps): WorkerLeaseRenewer {
    const now = deps.now ?? (() => Date.now());
    const eventIntervalMs = deps.eventIntervalMs ?? WORKER_LEASE_EVENT_RENEW_INTERVAL_MS;
    const runningIntervalMs = deps.runningIntervalMs ?? WORKER_LEASE_RUNNING_RENEW_INTERVAL_MS;

    let lastAttemptAt = 0;
    let inflight: Promise<void> | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let stopped = false;
    let disposed = false;

    const clearTimer = (): void => {
        if (timer === undefined) return;
        clearInterval(timer);
        timer = undefined;
    };

    const stopForGood = (): void => {
        stopped = true;
        clearTimer();
    };

    const renewNow = (): Promise<void> => {
        if (disposed || stopped) return Promise.resolve();
        if (inflight !== undefined) return inflight;
        const run = (async () => {
            try {
                const lease = await deps.leaseOfSession(deps.sessionId);
                if (lease === undefined) return;
                if (lease.status !== 'active' && lease.status !== 'expired') {
                    stopForGood();
                    return;
                }
                await deps.heartbeat({ leaseId: lease.id, token: lease.fencingToken });
            } catch (error) {
                if (isTerminalRenewError(error)) stopForGood();
                // 非终态错误（database is locked 等）：吞掉，下个事件 / 下个 60s 定时再试
            }
        })();
        const tracked = run.finally(() => {
            if (inflight === tracked) inflight = undefined;
        });
        inflight = tracked;
        return tracked;
    };

    const noteActivity = (): void => {
        if (disposed || stopped) return;
        const at = now();
        // 首次事件（lastAttemptAt = 0）立刻续；之后按窗口节流
        if (lastAttemptAt > 0 && at - lastAttemptAt < eventIntervalMs) return;
        lastAttemptAt = at;
        void renewNow();
    };

    const startRunning = (): void => {
        if (disposed || stopped || timer !== undefined) return;
        timer = setInterval(() => {
            if (disposed) return;
            if (stopped) {
                clearTimer();
                return;
            }
            void renewNow();
        }, runningIntervalMs);
        (timer as { unref?: () => void }).unref?.();
    };

    const stopRunning = (): void => {
        clearTimer();
    };

    const dispose = (): void => {
        disposed = true;
        clearTimer();
    };

    return { noteActivity, startRunning, stopRunning, renewNow, dispose };
}
