// maintenance-stats.test.ts —— 系统维护任务耗时的记账 + 健康报告 + /metrics（#1091；#136 合并时从 maintenance.test.ts 改名）。
//
// 为什么要有这层：启动卡顿复现出来不是装配慢，而是 listen 后同一 tick 同步跑的
// retention sweep（660MB 库上 14.8s）；而 lag 的「刚启动 60s 不算」会把这一下抹平。
// 所以验收盯住：记账算得准、health 报得出来（不看 uptime）、/metrics 有可画的线。

import { afterEach, describe, expect, it } from 'vitest';

import { healthOf, type Footprint } from '../server/health';
import {
    maintenanceJobs,
    recordMaintenanceJob,
    resetMaintenanceJobs,
    timedMaintenanceJob,
} from '../server/maintenance-stats';
import { renderPrometheus } from '../server/prom-metrics';

const empty: Footprint = { at: Date.now(), entries: [], totalBytes: 0 };

afterEach(() => {
    resetMaintenanceJobs();
});

describe('maintenance 记账', () => {
    it('M1 同一任务多次执行：累计次数 / 失败数 / 最慢一次 / 最近一次', () => {
        recordMaintenanceJob({ job: 'retention_sweep', startedAt: 1_000, durationMs: 500, ok: true, summary: '清理 3 条' });
        recordMaintenanceJob({ job: 'retention_sweep', startedAt: 5_000, durationMs: 14_830, ok: true, summary: '清理 9 条' });
        recordMaintenanceJob({ job: 'retention_sweep', startedAt: 9_000, durationMs: 300, ok: false, summary: 'database is locked' });

        const [job] = maintenanceJobs();
        expect(job?.job).toBe('retention_sweep');
        expect(job?.runs).toBe(3);
        expect(job?.failures).toBe(1);
        expect(job?.maxDurationMs).toBe(14_830);
        expect(job?.lastStartedAt).toBe(9_000);
        expect(job?.lastDurationMs).toBe(300);
        expect(job?.lastOk).toBe(false);
        expect(job?.lastSummary).toBe('database is locked');
    });

    it('M2 多个任务按最近执行排序；reset 清空', () => {
        recordMaintenanceJob({ job: 'debug_log_prune', startedAt: 100, durationMs: 50, ok: true });
        recordMaintenanceJob({ job: 'retention_sweep', startedAt: 200, durationMs: 80, ok: true });
        expect(maintenanceJobs().map((job) => job.job)).toEqual(['retention_sweep', 'debug_log_prune']);
        resetMaintenanceJobs();
        expect(maintenanceJobs()).toEqual([]);
    });

    it('M3 timedMaintenanceJob 成功 / 失败都记账并原样放行', async () => {
        const ok = await timedMaintenanceJob('debug_log_prune', () => 3, (n) => `删 ${n} 个`);
        expect(ok).toBe(3);
        const first = maintenanceJobs()[0];
        expect(first?.job).toBe('debug_log_prune');
        expect(first?.lastOk).toBe(true);
        expect(first?.lastSummary).toBe('删 3 个');

        await expect(
            timedMaintenanceJob(
                'debug_log_prune',
                () => Promise.reject(new Error('boom')),
                () => 'never',
            ),
        ).rejects.toThrow('boom');
        const second = maintenanceJobs()[0];
        expect(second?.runs).toBe(2);
        expect(second?.failures).toBe(1);
        expect(second?.lastOk).toBe(false);
        expect(second?.lastSummary).toBe('boom');
    });
});

describe('healthOf 带 maintenance', () => {
    it('M4 快速（<1s）→ 安静，不出 finding', () => {
        const report = healthOf({
            footprint: empty,
            maintenance: [{ job: 'retention_sweep', runs: 1, failures: 0, lastStartedAt: 1, lastDurationMs: 20, maxDurationMs: 20, lastOk: true }],
        });
        expect(report.checks.some((check) => check.what === 'maintenance')).toBe(false);
        expect(report.verdict).toBe('ok');
    });

    it('M5 慢（≥1s warn；≥5s bad）—— 且不看 uptime（启动尖峰也要报）', () => {
        const warn = healthOf({
            footprint: empty,
            uptimeMs: 5_000, // 刚启动 5 秒：lag 那条会抹平，maintenance 这条不许
            maintenance: [
                {
                    job: 'retention_sweep',
                    runs: 1,
                    failures: 0,
                    lastStartedAt: 1,
                    lastDurationMs: 1_200,
                    maxDurationMs: 1_200,
                    lastOk: true,
                },
            ],
        });
        const warnCheck = warn.checks.find((check) => check.what === 'maintenance');
        expect(warnCheck?.level).toBe('warn');
        expect(warnCheck?.detail).toContain('retention_sweep');
        expect(warnCheck?.detail).toContain('1.2s');

        const bad = healthOf({
            footprint: empty,
            uptimeMs: 5_000,
            maintenance: [
                {
                    job: 'retention_sweep',
                    runs: 1,
                    failures: 0,
                    lastStartedAt: 1,
                    lastDurationMs: 14_830,
                    maxDurationMs: 14_830,
                    lastOk: true,
                    lastSummary: '清理 26000 条',
                },
            ],
        });
        const badCheck = bad.checks.find((check) => check.what === 'maintenance');
        expect(badCheck?.level).toBe('bad');
        expect(badCheck?.detail).toContain('14.8s');
        expect(badCheck?.detail).toContain('清理 26000 条');
        expect(bad.verdict).toBe('bad');
    });

    it('M6 最近一次失败 → warn（哪怕耗时不长）', () => {
        const report = healthOf({
            footprint: empty,
            maintenance: [
                {
                    job: 'retention_sweep',
                    runs: 1,
                    failures: 1,
                    lastStartedAt: 1,
                    lastDurationMs: 20,
                    maxDurationMs: 20,
                    lastOk: false,
                    lastSummary: 'database is locked',
                },
            ],
        });
        const check = report.checks.find((item) => item.what === 'maintenance');
        expect(check?.level).toBe('warn');
        expect(check?.detail).toContain('database is locked');
    });
});

describe('renderPrometheus 带 maintenance', () => {
    it('M7 每个任务出耗时（秒）/ 最慢 / 时间戳 / 累计次数（按结果）', () => {
        const text = renderPrometheus(undefined, {
            home: '/h',
            launch: 'prod',
            env: 'production',
            maintenance: [
                {
                    job: 'retention_sweep',
                    runs: 3,
                    failures: 1,
                    lastStartedAt: 1_800_000_000_000,
                    lastDurationMs: 14_830,
                    maxDurationMs: 14_830,
                    lastOk: true,
                },
            ],
        });
        expect(text).toContain('diy2_maintenance_job_duration_seconds{job="retention_sweep"} 14.83');
        expect(text).toContain('diy2_maintenance_job_max_duration_seconds{job="retention_sweep"} 14.83');
        expect(text).toContain('diy2_maintenance_job_last_run_timestamp_seconds{job="retention_sweep"} 1800000000');
        expect(text).toContain('diy2_maintenance_job_runs_total{job="retention_sweep",result="ok"} 2');
        expect(text).toContain('diy2_maintenance_job_runs_total{job="retention_sweep",result="error"} 1');
        // 没给 maintenance 时不出这些线
        const plain = renderPrometheus(undefined, { home: '/h', launch: 'prod', env: 'production' });
        expect(plain).not.toContain('diy2_maintenance_job_duration_seconds');
    });
});
