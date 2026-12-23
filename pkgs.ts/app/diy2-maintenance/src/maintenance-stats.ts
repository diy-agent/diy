// maintenance-stats.ts —— 系统维护任务耗时的**监控派生**（2026-12-18；接 #136 调度器）。
//
// 来历：#1091 原本在这里做内存记账（recordMaintenanceJob / timedMaintenanceJob）——
// 那时清理还跑在启动路径里。后来 #136 把系统维护任务改成受控的后台任务调度器
// （`./maintenance`：定时 / 启停 / 运行记录落盘到 `maintenance-runs.json`）——再各记一份
// 就会打架，所以这里只做**转译**：把调度器 `list()` 的 `lastRun` / `recentRuns` 变成
// health 与 /metrics 读的那张表。
//
// 为什么要看这几个字段：retention-content-sweep 在 660MB 库上实测 14.8s；调度器把它挪到
// listen 之后延后跑、在子进程里跑，但**耗时本身**仍要能被看见（health 的 maintenance check
// 不看 uptime：刚启动那一下也要报）。

import type { MaintenanceRunStatus, MaintenanceTaskRow } from './maintenance';

export type MaintenanceJobStatus = MaintenanceRunStatus;

export interface MaintenanceJobStats {
    /** 任务 id（对齐调度器：`retention-content-sweep` / `debug-log-prune` / `content-store-evict`） */
    readonly job: string;
    /** 最近窗口内执行次数（调度器 keepRuns 截断，缺省 20 次） */
    readonly runs: number;
    readonly failures: number;
    readonly cancelled: number;
    readonly lastStartedAt: number;
    readonly lastDurationMs: number;
    /** 最近窗口内有史以来最慢一次（毫秒） */
    readonly maxDurationMs: number;
    readonly lastOk: boolean;
    readonly lastStatus?: MaintenanceJobStatus;
    readonly lastSummary?: string;
    /** 跑在独立子进程里（不占主进程事件循环）—— health 只看它的失败，耗时不报 lag warn */
    readonly offMainLoop?: boolean;
}

/**
 * 调度器行 → 监控口径（纯函数）。
 *
 * 没跑过的任务不出现（没有数据就没有线）；`recentRuns` 是**新的在前**（调度器保证），
 * `lastRun` 就是最近一次的那条记录。
 */
export function maintenanceStatsFromTasks(
    tasks: readonly Pick<MaintenanceTaskRow, 'id' | 'lastRun' | 'recentRuns'>[],
    workerJobIds: readonly string[] = [],
): MaintenanceJobStats[] {
    const out: MaintenanceJobStats[] = [];
    for (const task of tasks) {
        const last = task.lastRun;
        if (last === null) continue;
        let maxDurationMs = 0;
        let failures = 0;
        let cancelled = 0;
        for (const run of task.recentRuns) {
            const ms = Math.max(0, Math.round(run.durationMs));
            if (ms > maxDurationMs) maxDurationMs = ms;
            if (run.status === 'error') failures += 1;
            else if (run.status === 'cancelled') cancelled += 1;
        }
        out.push({
            job: task.id,
            runs: task.recentRuns.length,
            failures,
            cancelled,
            lastStartedAt: last.startedAt,
            lastDurationMs: Math.max(0, Math.round(last.durationMs)),
            maxDurationMs: Math.max(maxDurationMs, Math.max(0, Math.round(last.durationMs))),
            lastOk: last.status === 'ok',
            lastStatus: last.status,
            lastSummary: last.summary,
            ...(workerJobIds.includes(task.id) ? { offMainLoop: true } : {}),
        });
    }
    return out.sort((a, b) => b.lastStartedAt - a.lastStartedAt);
}
