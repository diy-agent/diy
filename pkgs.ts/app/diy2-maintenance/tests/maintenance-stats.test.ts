// maintenance-stats.test.ts —— 系统维护任务耗时：调度器记录 → health 报告 + /metrics（#1091 → #136 派生版）。
//
// 为什么要有这层：#136 把维护任务交给调度器（./maintenance）跑，health 与 /metrics 不再
// 自己记账，而是读调度器 list() 的 lastRun / recentRuns。验收盯住三件事：
//   · 派生算得准（最近一次 / 最慢 / 失败数 / 取消数 / 排序；没跑过的不出现）
//   · health 报得出来（≥1s warn、≥5s bad、失败 warn；不看 uptime；cancelled 不算故障）
//   · /metrics 有可画的线（耗时 / 最慢 / 时间戳 / 最近是否成功 / 最近窗口次数）

import { describe, expect, it } from 'vitest';

import { healthOf, type Footprint } from '@diy-agent/diy2-observability';
import type { MaintenanceRunRecord } from '../src/maintenance';
import { maintenanceStatsFromTasks, type MaintenanceJobStats } from '../src/maintenance-stats';
import { renderPrometheus } from '@diy-agent/diy2-observability';

const empty: Footprint = { at: Date.now(), entries: [], totalBytes: 0 };

function run(
    status: MaintenanceRunRecord['status'],
    startedAt: number,
    durationMs: number,
    summary = 'x',
): MaintenanceRunRecord {
    return {
        id: `r-${String(startedAt)}`,
        trigger: 'schedule',
        startedAt,
        endedAt: startedAt + durationMs,
        durationMs,
        status,
        summary,
    };
}

/** 调度器行的最小形状：lastRun = 最后一条，recentRuns = 新的在前 */
function task(id: string, chronological: MaintenanceRunRecord[]) {
    return {
        id,
        lastRun: chronological.length > 0 ? (chronological[chronological.length - 1] ?? null) : null,
        recentRuns: [...chronological].reverse(),
    };
}

function statsOf(
    id: string,
    durationMs: number,
    status: MaintenanceRunRecord['status'] = 'ok',
    summary = '清理 N 条',
    workerJobIds: readonly string[] = [],
) {
    return maintenanceStatsFromTasks([task(id, [run(status, 1_000, durationMs, summary)])], workerJobIds);
}

describe('maintenanceStatsFromTasks（调度器记录 → 监控口径）', () => {
    it('M1 同一任务多次：次数 / 失败数 / 取消数 / 最慢一次 / 最近一次 / 状态', () => {
        const stats = maintenanceStatsFromTasks([
            task('retention-content-sweep', [
                run('ok', 1_000, 500, '清理 3 条'),
                run('ok', 5_000, 14_830, '清理 9 条'),
                run('error', 9_000, 300, 'database is locked'),
                run('cancelled', 9_500, 100, '用户停止'),
            ]),
        ]);
        const [job] = stats;
        expect(job?.job).toBe('retention-content-sweep');
        expect(job?.runs).toBe(4);
        expect(job?.failures).toBe(1);
        expect(job?.cancelled).toBe(1);
        expect(job?.maxDurationMs).toBe(14_830);
        expect(job?.lastStartedAt).toBe(9_500);
        expect(job?.lastDurationMs).toBe(100);
        expect(job?.lastOk).toBe(false);
        expect(job?.lastStatus).toBe('cancelled');
        expect(job?.lastSummary).toBe('用户停止');
    });

    it('M2 按最近一次排序；没跑过的任务不出现', () => {
        const stats = maintenanceStatsFromTasks([
            task('debug-log-prune', [run('ok', 200, 50)]),
            task('retention-content-sweep', [run('ok', 1_000, 80)]),
            task('content-store-evict', []),
        ]);
        expect(stats.map((job) => job.job)).toEqual(['retention-content-sweep', 'debug-log-prune']);
    });
});

describe('healthOf 带 maintenance', () => {
    it('M4 快速（<1s）→ 安静，不出 finding', () => {
        const report = healthOf({
            footprint: empty,
            maintenance: statsOf('retention-content-sweep', 20),
        });
        expect(report.checks.some((check) => check.what === 'maintenance')).toBe(false);
        expect(report.verdict).toBe('ok');
    });

    it('M5 慢（≥1s warn；≥5s bad）—— 且不看 uptime（启动尖峰也要报）', () => {
        const warn = healthOf({
            footprint: empty,
            uptimeMs: 5_000, // 刚启动 5 秒：lag 那条会抹平，maintenance 这条不许
            maintenance: statsOf('content-store-evict', 1_200),
        });
        const warnCheck = warn.checks.find((check) => check.what === 'maintenance');
        expect(warnCheck?.level).toBe('warn');
        expect(warnCheck?.detail).toContain('content-store-evict');
        expect(warnCheck?.detail).toContain('1.2s');

        const bad = healthOf({
            footprint: empty,
            uptimeMs: 5_000,
            maintenance: statsOf('content-store-evict', 14_830, 'ok', '清理 26000 条'),
        });
        const badCheck = bad.checks.find((check) => check.what === 'maintenance');
        expect(badCheck?.level).toBe('bad');
        expect(badCheck?.detail).toContain('14.8s');
        expect(badCheck?.detail).toContain('清理 26000 条');
        expect(bad.verdict).toBe('bad');
    });

    it('M5b 子进程任务（offMainLoop）慢不报 health —— 它不占主循环；失败仍报 warn', () => {
        const slowWorker = healthOf({
            footprint: empty,
            maintenance: statsOf('retention-content-sweep', 14_830, 'ok', '清完了', ['retention-content-sweep']),
        });
        expect(slowWorker.checks.some((check) => check.what === 'maintenance')).toBe(false);
        expect(slowWorker.verdict).toBe('ok');

        const failedWorker = healthOf({
            footprint: empty,
            maintenance: statsOf('retention-content-sweep', 20, 'error', 'worker 挂了', ['retention-content-sweep']),
        });
        expect(failedWorker.checks.find((check) => check.what === 'maintenance')?.level).toBe('warn');
    });

    it('M6 最近一次失败 → warn（哪怕耗时不长）；取消不算故障', () => {
        const report = healthOf({
            footprint: empty,
            maintenance: statsOf('content-store-evict', 20, 'error', 'database is locked'),
        });
        const check = report.checks.find((item) => item.what === 'maintenance');
        expect(check?.level).toBe('warn');
        expect(check?.detail).toContain('database is locked');

        const cancelled = healthOf({
            footprint: empty,
            maintenance: statsOf('content-store-evict', 20_000, 'cancelled', '用户停止'),
        });
        expect(cancelled.checks.some((item) => item.what === 'maintenance')).toBe(false);
        expect(cancelled.verdict).toBe('ok');
    });
});

describe('renderPrometheus 带 maintenance', () => {
    it('M7 每个任务出耗时（秒）/ 最慢 / 时间戳 / 最近是否成功 / 最近窗口次数（按结果）', () => {
        const stats: MaintenanceJobStats[] = maintenanceStatsFromTasks([
            task('retention-content-sweep', [run('ok', 1_000, 500), run('ok', 2_000, 600), run('error', 3_000, 14_830)]),
        ]);
        const text = renderPrometheus(undefined, {
            home: '/h',
            launch: 'prod',
            env: 'production',
            maintenance: stats,
        });
        expect(text).toContain('diy2_maintenance_job_duration_seconds{job="retention-content-sweep"} 14.83');
        expect(text).toContain('diy2_maintenance_job_max_duration_seconds{job="retention-content-sweep"} 14.83');
        expect(text).toContain('diy2_maintenance_job_last_run_timestamp_seconds{job="retention-content-sweep"} 3');
        expect(text).toContain('diy2_maintenance_job_last_ok{job="retention-content-sweep"} 0');
        expect(text).toContain('diy2_maintenance_job_runs_recent{job="retention-content-sweep",result="ok"} 2');
        expect(text).toContain('diy2_maintenance_job_runs_recent{job="retention-content-sweep",result="error"} 1');
        expect(text).toContain('diy2_maintenance_job_runs_recent{job="retention-content-sweep",result="cancelled"} 0');
        // 没给 maintenance 时不出这些线
        const plain = renderPrometheus(undefined, { home: '/h', launch: 'prod', env: 'production' });
        expect(plain).not.toContain('diy2_maintenance_job_duration_seconds');
    });
});
