// maintenance-stats.ts —— 系统维护任务耗时的**记账**（原 #1091 的 maintenance.ts 的记账层）。
//
// 2026-12-18 合入 #136：`maintenance.ts` 这个名字归**调度器**（任务表 / 定时 / 启停 / 运行记录），
// 这一层内存记账分出来住这里（health.ts / prom-metrics.ts 从这里读）。
// 后续 health / metrics 会改从调度器的 lastRun / recentRuns 派生，届时这层可退役。
//
// 为什么要记这一笔（2026-12-18）：启动卡顿复现出来不是装配慢，而是 listen 之后同一 tick
// 同步跑的 `startRetentionLoop()` → `sweepRetention()`（660MB 库上 14.8s）。这种「维护任务
// 吃事件循环」从 lag 上看是一个启动尖峰，而 `healthOf` 会按 `uptimeMs < 60s` 把它当
// 启动尖峰忽略掉 —— 于是最该被看见的事反而被抹平了。这里给每个维护任务记「最近一次
// 跑了多久、成没成、跑了几次」，/api/health 与 /metrics 都从这里读。
//
// 只存**进程内**（不落盘）：重启后旧账没有意义（新进程里跑的是新一轮），而它要回答的
// 问题就是「刚才那轮启动的维护任务花了多久」—— 那一刻它就在内存里。

export interface MaintenanceJobRun {
    /** 任务名（机器可读、低基数）：`retention_sweep` / `debug_log_prune` / `content_sweep` / `delivery_prune` */
    readonly job: string;
    /** 开始时时刻（毫秒） */
    readonly startedAt: number;
    /** 耗时（毫秒） */
    readonly durationMs: number;
    readonly ok: boolean;
    /** 一行摘要（清了什么 / 错误信息）—— 只给人看，不进指标标签 */
    readonly summary?: string;
}

export interface MaintenanceJobStats {
    readonly job: string;
    /** 累计执行次数 */
    readonly runs: number;
    /** 累计失败次数 */
    readonly failures: number;
    /** 最近一次开始时刻（毫秒） */
    readonly lastStartedAt: number;
    /** 最近一次耗时（毫秒） */
    readonly lastDurationMs: number;
    /** 有史以来最慢一次（毫秒） */
    readonly maxDurationMs: number;
    readonly lastOk: boolean;
    readonly lastSummary?: string;
}

const stats = new Map<string, MaintenanceJobStats>();

/** 记一次执行（由调用方在任务结束后调；失败也要记 —— 失败同样该被看见） */
export function recordMaintenanceJob(run: MaintenanceJobRun): void {
    const prev = stats.get(run.job);
    stats.set(run.job, {
        job: run.job,
        runs: (prev?.runs ?? 0) + 1,
        failures: (prev?.failures ?? 0) + (run.ok ? 0 : 1),
        lastStartedAt: run.startedAt,
        lastDurationMs: Math.max(0, Math.round(run.durationMs)),
        maxDurationMs: Math.max(prev?.maxDurationMs ?? 0, Math.max(0, Math.round(run.durationMs))),
        lastOk: run.ok,
        ...(run.summary === undefined ? {} : { lastSummary: run.summary }),
    });
}

/** 当前各任务的最新状态（最近执行的排前面） */
export function maintenanceJobs(): MaintenanceJobStats[] {
    return [...stats.values()].sort((a, b) => b.lastStartedAt - a.lastStartedAt);
}

/** 单测用：清掉内存账本 */
export function resetMaintenanceJobs(): void {
    stats.clear();
}

/**
 * 包一段可能会抛的维护任务：量耗时、记一笔，再把结果/异常原样放行。
 * `summary` 由调用方给（成功时用它说明清了什么；失败时用错误信息）。
 */
export async function timedMaintenanceJob<T>(
    job: string,
    run: () => Promise<T> | T,
    summary: (result: T) => string | undefined,
): Promise<T> {
    const startedAt = Date.now();
    try {
        const result = await run();
        const text = summary(result);
        recordMaintenanceJob({
            job,
            startedAt,
            durationMs: Date.now() - startedAt,
            ok: true,
            ...(text === undefined ? {} : { summary: text }),
        });
        return result;
    } catch (error) {
        recordMaintenanceJob({
            job,
            startedAt,
            durationMs: Date.now() - startedAt,
            ok: false,
            summary: error instanceof Error ? error.message : String(error),
        });
        throw error;
    }
}
