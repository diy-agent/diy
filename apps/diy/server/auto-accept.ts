// auto-accept.ts —— auto 审批挡下的自动验收 / 归档调度器（2026-12-30 Work #276）。
//
// 背景：
//   · 原来自动验收由 flow-loop 的 autoAccept 做（2026-12-30 flow 模块暂停 → prod 已关掉）；
//   · 关掉之后 auto 挡的 Work 没人收，全堆在人身上。
//
// 这里只做**调度**（去抖合并 / 单飞 / 兜底扫描）——「能不能收」的判据不在这里：
//   动作由 app 注入的 `attempt` 实现，它内部调用与 `works.accept` 同一份核心逻辑
//   （同一套前置检查 + assertAcceptActor），所以本模块不会和手动验收分叉。
//
// 幂等 / 防循环：
//   · 同一个 workId 同时在跑只跑一次（inFlight）—— 在跑期间新的 schedule 直接丢弃；
//   · attempt 内部先看 Work 是否已 closed；已归档直接返回 false；
//   · 验收会写 WorkItem（done → closed）→ 触发 store 的 onLedgerChange → 又 schedule 同 id：
//     去抖后 attempt 看见已 closed → 空跑一次，不会递归。
//
// 兜底：默认 60s 扫一遍候选（open Work 且有 WorkItem 且无 open 条目）；事件驱动是主路。
// 启动时 app 会先手动 `scanNow()` 一次（补上停机期间攒下的可验收 Work）。

export interface AutoAcceptSchedulerDeps {
    /** 试收一个 Work：true = 本次验收归档成功（False = 不符合条件 / 跳过）；不要抛（抛了调度器只记日志） */
    attempt: (workId: string) => Promise<boolean>;
    /** 候选 Work id（兜底扫描用；只读） */
    candidates: () => Promise<readonly string[]>;
    /** 事件去抖（缺省 50ms）：同一 tick 的多次账本写合并成一次 */
    debounceMs?: number;
    /** 兜底扫描间隔（缺省 60s；0 = 不扫，只靠事件） */
    scanIntervalMs?: number;
    log?: (message: string, data?: Record<string, unknown>) => void;
}

export interface AutoAcceptScheduler {
    /** 事件触发：队列里没有就排上（去抖后统一处理） */
    schedule: (workId: string) => void;
    /** 立即拉一次候选并排队（切到 auto / 启动时用） */
    scanNow: () => Promise<void>;
    /** 停掉定时器（app close 时调） */
    stop: () => void;
}

export function createAutoAcceptScheduler(deps: AutoAcceptSchedulerDeps): AutoAcceptScheduler {
    const debounceMs = deps.debounceMs ?? 50;
    const scanIntervalMs = deps.scanIntervalMs ?? 60_000;
    const pending = new Set<string>();
    const inFlight = new Set<string>();
    let flushTimer: ReturnType<typeof setTimeout> | undefined;
    let sweepTimer: ReturnType<typeof setInterval> | undefined;
    let stopped = false;

    const runOne = async (workId: string): Promise<void> => {
        if (stopped || inFlight.has(workId)) return;
        pending.delete(workId);
        inFlight.add(workId);
        try {
            const accepted = await deps.attempt(workId);
            if (accepted) deps.log?.('自动挡验收归档', { workId });
        } catch (error) {
            deps.log?.('自动验收尝试异常（已跳过该 Work）', {
                workId,
                error: error instanceof Error ? error.message : String(error),
            });
        } finally {
            inFlight.delete(workId);
        }
    };

    const flush = async (): Promise<void> => {
        flushTimer = undefined;
        const ids = [...pending];
        pending.clear();
        for (const id of ids) {
            if (stopped) return;
            await runOne(id);
        }
    };

    const schedule = (workId: string): void => {
        if (stopped || workId === '' || inFlight.has(workId)) return;
        pending.add(workId);
        if (flushTimer !== undefined) return;
        flushTimer = setTimeout(() => {
            void flush();
        }, debounceMs);
        (flushTimer as { unref?: () => void }).unref?.();
    };

    const scanNow = async (): Promise<void> => {
        if (stopped) return;
        try {
            const ids = await deps.candidates();
            for (const id of ids) schedule(id);
        } catch (error) {
            deps.log?.('自动验收候选扫描失败', { error: error instanceof Error ? error.message : String(error) });
        }
    };

    if (scanIntervalMs > 0) {
        sweepTimer = setInterval(() => {
            void scanNow();
        }, scanIntervalMs);
        (sweepTimer as { unref?: () => void }).unref?.();
    }

    const stop = (): void => {
        stopped = true;
        pending.clear();
        if (flushTimer !== undefined) {
            clearTimeout(flushTimer);
            flushTimer = undefined;
        }
        if (sweepTimer !== undefined) {
            clearInterval(sweepTimer);
            sweepTimer = undefined;
        }
    };

    return { schedule, scanNow, stop };
}
