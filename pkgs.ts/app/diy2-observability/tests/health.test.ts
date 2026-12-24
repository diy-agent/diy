// health.test.ts —— 「这台实例健不健康、慢在哪」（u56）。
//
// 为什么这层必须有判据：2026-12-11 那次，会话日志被观测数据灌到 1.5GB，事件循环每步
// 冻结 6~9 秒，而**界面上什么都看不出来**。所以这里的验收不是「有输出」，而是：
//   H1 数据体积读得准（字节 / 文件数 / 最胖的那个），并且有缓存（不让观测自己变成热路径）
//   H2 判定说得出「哪一项、多少、下一步看什么」，不是一串数字
//   H3 健康时**安静**（不输出一堆 ok 把真正的警告淹掉）
//   H4 同一份数据也进 `/metrics`（外部监控才有东西可画）

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    DATA_BUDGETS,
    footprintOf,
    healthLine,
    healthOf,
    resetFootprintCache,
    type Footprint,
} from '../src/health';
import { renderPrometheus } from '../src/prom-metrics';
import { traceRotateOf } from '../src/trace';

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-health-'));
    resetFootprintCache();
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    resetFootprintCache();
});

function writeFile(path: string, bytes: number): void {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'x'.repeat(bytes));
}

describe('footprintOf', () => {
    it('H1 读出每类的字节 / 文件数 / 最胖的那个', () => {
        writeFile(join(home, 'sessions', 'bot-a.jsonl'), 300);
        writeFile(join(home, 'sessions', 'bot-b.jsonl'), 700);
        writeFile(join(home, 'log', 'trace', '2026-12-11.jsonl'), 100);
        const footprint = footprintOf(home, { refresh: true });
        const sessions = footprint.entries.find((entry) => entry.kind === 'sessions');
        expect(sessions?.bytes).toBe(1000);
        expect(sessions?.files).toBe(2);
        expect(sessions?.largest).toEqual({ name: 'bot-b.jsonl', bytes: 700 });
        expect(footprint.entries.find((entry) => entry.kind === 'trace')?.bytes).toBe(100);
        // 不存在的目录不出现（而不是 0）
        expect(footprint.entries.find((entry) => entry.kind === 'profile')).toBeUndefined();
        // spool 在 trace 里面，合计时不重复算；spool 按出口分子目录，子目录里的批次也要算进来
        writeFile(join(home, 'log', 'trace', 'spool', 'p1.json'), 50);
        writeFile(join(home, 'log', 'trace', 'spool', 'langfuse', 'p2.json'), 70);
        const again = footprintOf(home, { refresh: true });
        expect(again.totalBytes).toBe(1100);
        const spool = again.entries.find((entry) => entry.kind === 'spool');
        expect(spool?.bytes).toBe(120);
        expect(spool?.files).toBe(2);
    });

    it('H1c 缓存按数据根分开：换个 home 不会拿到上一个根的读数', () => {
        writeFile(join(home, 'sessions', 'a.jsonl'), 10);
        const first = footprintOf(home, { refresh: true });
        expect(first.entries.find((e) => e.kind === 'sessions')?.bytes).toBe(10);

        const otherHome = mkdtempSync(join(tmpdir(), 'diy2-health-other-'));
        try {
            writeFile(join(otherHome, 'sessions', 'a.jsonl'), 999);
            const second = footprintOf(otherHome);
            expect(second.entries.find((e) => e.kind === 'sessions')?.bytes).toBe(999);
            // 再回到第一个根：仍拿到它自己的那份
            expect(footprintOf(home).entries.find((e) => e.kind === 'sessions')?.bytes).toBe(10);
        } finally {
            rmSync(otherHome, { recursive: true, force: true });
        }
    });

    it('H1b 15 秒内命中缓存（观测不许变成热路径），refresh 才重读', () => {
        writeFile(join(home, 'sessions', 'a.jsonl'), 10);
        const first = footprintOf(home, { refresh: true });
        writeFile(join(home, 'sessions', 'b.jsonl'), 10);
        expect(footprintOf(home).entries.find((e) => e.kind === 'sessions')?.bytes).toBe(10);
        expect(footprintOf(home, { refresh: true }).entries.find((e) => e.kind === 'sessions')?.bytes).toBe(20);
        expect(first.at).toBeGreaterThan(0);
    });
});

function footprintWith(entries: Footprint['entries']): Footprint {
    return { at: Date.now(), entries, totalBytes: entries.reduce((sum, e) => sum + e.bytes, 0) };
}

describe('healthOf', () => {
    it('H3 一切正常时不出任何 finding，verdict = ok', () => {
        const report = healthOf({
            footprint: footprintWith([{ kind: 'sessions', bytes: 1024, files: 1 }]),
            lagMs: { max: 10, mean: 2, cpuRatio: 0.1 },
            rssBytes: 200 * 1024 * 1024,
        });
        expect(report.verdict).toBe('ok');
        expect(report.checks.filter((check) => check.level !== 'ok')).toHaveLength(0);
        expect(healthLine(report)).toContain('ok');
    });

    it('H2b lag 输入单位是毫秒：245ms 是 0.25s（warn），不是 245 秒（bad）', () => {
        const report = healthOf({
            footprint: footprintWith([]),
            lagMs: { max: 245.65, mean: 24.738, cpuRatio: 0.19 },
        });
        expect(report.verdict).toBe('warn');
        const lag = report.checks.find((check) => check.what === 'lag');
        expect(lag?.detail).toContain('0.25s');
        expect(lag?.detail).toContain('0.025s');
        expect(lag?.detail).not.toContain('245');
    });

    it('H2 事件循环延迟高 → 说清是「自己在算」还是「在等」', () => {
        const busy = healthOf({
            footprint: footprintWith([]),
            lagMs: { max: 6500, mean: 300, cpuRatio: 0.9 },
        });
        expect(busy.verdict).toBe('bad');
        const lag = busy.checks.find((check) => check.what === 'lag');
        expect(lag?.detail).toContain('6.50s');
        expect(lag?.hint).toContain('本进程自己在算');

        const starved = healthOf({
            footprint: footprintWith([]),
            lagMs: { max: 100, mean: 50, cpuRatio: 0.05 },
        });
        expect(starved.checks.find((check) => check.what === 'lag')?.hint).toContain('同步 IO');
    });

    it('H2c 本机最慢的 span 超过 1 秒要出现在结论里', () => {
        const report = healthOf({
            footprint: footprintWith([]),
            slowest: [{ name: 'diy2.db', ms: 7300, traceId: 'abcdef1234567890' }],
        });
        const slow = report.checks.find((check) => check.what === 'slow_span');
        expect(slow?.detail).toContain('7.3s');
        expect(slow?.detail).toContain('abcdef12');
        expect(report.verdict).toBe('bad');
    });

    it('H2c1 最慢项带 brief：慢在哪里一眼看出来（375s bash 的教训）', () => {
        const report = healthOf({
            footprint: footprintWith([]),
            slowest: [
                { name: 'diy2.tool.bash', ms: 375_735, brief: '轮询回测房间进展（最多约 8 分钟）' },
            ],
        });
        const slow = report.checks.find((check) => check.what === 'slow_span');
        expect(slow?.detail).toContain('375.7s');
        expect(slow?.detail).toContain('轮询回测房间进展');
    });

    it('H2c2 「等上游模型」不算本机不健康：只给 warn，并说清不是本机的耗时', () => {
        const report = healthOf({
            footprint: footprintWith([]),
            slowest: [{ name: 'diy2.llm.request', ms: 9000 }],
        });
        // 不再出现 slow_span（那是本机判据），换成 llm_wait
        expect(report.checks.some((check) => check.what === 'slow_span')).toBe(false);
        const wait = report.checks.find((check) => check.what === 'llm_wait');
        expect(wait?.level).toBe('warn');
        expect(wait?.detail).toContain('9.0s');
        expect(wait?.hint).toContain('不是本机的耗时');
        expect(report.verdict).toBe('warn');
    });

    it('H2f lagMs 按毫秒收：84.35ms 记作 0.08s（不能虚报成 84.35s / bad）', () => {
        const report = healthOf({
            footprint: footprintWith([]),
            lagMs: { max: 84.35, mean: 14.105, cpuRatio: 0.27 },
            uptimeMs: 600_000,
        });
        const lag = report.checks.find((check) => check.what === 'lag');
        expect(lag?.level).toBe('ok');
        expect(lag?.detail).toContain('0.08s');
        expect(report.verdict).toBe('ok');
    });

    it('H2d 启动 60 秒内的 lag 尖峰不算故障（否则刚起来的实例一看就是 bad）', () => {
        const warm = healthOf({
            footprint: footprintWith([]),
            lagMs: { max: 1060, mean: 326, cpuRatio: 0.05 },
            uptimeMs: 8_000,
        });
        const lagCheck = warm.checks.find((check) => check.what === 'lag');
        expect(lagCheck?.level).toBe('ok');
        expect(lagCheck?.detail).toContain('启动尖峰不计');
        expect(warm.verdict).toBe('ok');

        const settled = healthOf({
            footprint: footprintWith([]),
            lagMs: { max: 1060, mean: 326, cpuRatio: 0.05 },
            uptimeMs: 600_000,
        });
        expect(settled.checks.find((check) => check.what === 'lag')?.level).toBe('bad');
        expect(settled.verdict).toBe('bad');
    });

    it('H2e 库大小一直报（常态下也有数可看），超 1GB 才升级成警告', () => {
        const small = healthOf({ footprint: footprintWith([]), dbBytes: 328 * 1024 * 1024 });
        const dbCheck = small.checks.find((check) => check.what === 'db');
        expect(dbCheck?.level).toBe('ok');
        expect(dbCheck?.detail).toContain('328MB');
        expect(dbCheck?.hint).toBeUndefined();
        expect(small.verdict).toBe('ok');

        expect(healthOf({ footprint: footprintWith([]), dbBytes: 1.5 * 1024 * 1024 * 1024 }).verdict).toBe('warn');
    });

    it('H2c3 容器 span（turn / step）不参与「最慢」判据', () => {
        const report = healthOf({
            footprint: footprintWith([]),
            slowest: [
                { name: 'diy2.turn', ms: 12_000 },
                { name: 'diy2.step', ms: 11_000 },
                { name: 'diy2.tool.bash', ms: 300 },
            ],
        });
        expect(report.checks.some((check) => check.what === 'slow_span')).toBe(false);
        expect(report.verdict).toBe('ok');
    });

    it('trace 预算与轮转配置同一真源（不再写死 64MB）', () => {
        const rotate = traceRotateOf();
        expect(DATA_BUDGETS.trace).toBe(rotate.maxBytes * (rotate.maxFiles + 1) * rotate.maxDays);
    });

    it('H2d 超预算的数据类只有 sessions/trace 这些有预算的才判（backup 等不给预算）', () => {
        const report = healthOf({
            footprint: footprintWith([{ kind: 'backup', bytes: 10 * 1024 * 1024 * 1024, files: 1 }]),
        });
        expect(report.checks.some((check) => check.what === 'backup')).toBe(false);
        // 但总量超了要说
        expect(report.checks.some((check) => check.what === 'data_total')).toBe(true);
    });
});

describe('renderPrometheus 带上数据体积', () => {
    it('H4 每类一条 diy2_data_bytes（会话日志已退役，不再有 journal 指标）', () => {
        const text = renderPrometheus(undefined, {
            home: '/tmp/x',
            launch: 'prod',
            env: 'production',
            footprint: footprintWith([
                { kind: 'sessions', bytes: 2048, files: 1, largest: { name: 'bot-a.jsonl', bytes: 2048 } },
                { kind: 'trace', bytes: 512, files: 2 },
            ]),
        });
        expect(text).toContain('diy2_data_bytes{kind="sessions"} 2048');
        expect(text).toContain('diy2_data_bytes{kind="trace"} 512');
        expect(text).toContain('diy2_data_total_bytes 2560');
        // 会话日志退役（u258）：这两条指标删掉了，别再冒出来
        expect(text).not.toContain('diy2_journal_largest_file_bytes');
        expect(text).not.toContain('diy2_journal_file_budget_bytes');
        // 预算线来自同一张表：给了预算的每一类都要有（漏一类 = 面板上少一条阈值线）
        for (const kind of ['trace', 'request', 'profile', 'spool']) {
            expect(text).toContain(`diy2_data_budget_bytes{kind="${kind}"}`);
        }
        expect(text).not.toContain('diy2_data_budget_bytes{kind="backup"}');
        // sessions 是历史备份，也不判预算
        expect(text).not.toContain('diy2_data_budget_bytes{kind="sessions"}');
    });
});

describe('启动风暴（restarts）', () => {
    const empty: Footprint = { at: Date.now(), entries: [], totalBytes: 0 };

    it('H5 每次都活不过 60s → bad（形状判据：只有 keepalive / 循环脚本会这样）', () => {
        const report = healthOf({
            footprint: empty,
            restarts: { count: 3, windowMs: 10 * 60_000, avgUptimeMs: 21_100 },
        });
        const check = report.checks.find((item) => item.what === 'restarts');
        expect(check?.level).toBe('bad');
        expect(check?.detail).toContain('3 次');
        expect(check?.detail).toContain('21.1s');
        expect(check?.hint).toContain('bootout');
        expect(report.verdict).toBe('bad');
    });

    it('H6 10 分钟内 ≥6 次 → bad（哪怕每次都活得不短）', () => {
        const report = healthOf({
            footprint: empty,
            restarts: { count: 6, windowMs: 10 * 60_000, avgUptimeMs: 200_000 },
        });
        expect(report.checks.find((item) => item.what === 'restarts')?.level).toBe('bad');
        expect(report.verdict).toBe('bad');
    });

    it('H6b 手动 restart 三次（每次活了几分钟）→ warn，别诬陷 keepalive', () => {
        const report = healthOf({
            footprint: empty,
            restarts: { count: 3, windowMs: 10 * 60_000, avgUptimeMs: 200_000 },
        });
        const check = report.checks.find((item) => item.what === 'restarts');
        expect(check?.level).toBe('warn');
        expect(check?.hint).toContain('如果');
        expect(report.verdict).toBe('warn');
    });

    it('H7 少于阈值 → 不出现（健康时安静：一次正常启动不许被报成故障）', () => {
        const report = healthOf({ footprint: empty, restarts: { count: 1, windowMs: 10 * 60_000 } });
        expect(report.checks.some((item) => item.what === 'restarts')).toBe(false);
        expect(report.verdict).toBe('ok');
    });

    it('H8 一句话摘要先挑 bad：warn 级的重启不许把同报告的 bad 盖掉', () => {
        const report = healthOf({
            footprint: empty,
            restarts: { count: 3, windowMs: 10 * 60_000, avgUptimeMs: 200_000 }, // warn
            lagMs: { max: 6000, mean: 1000, cpuRatio: 0.9 }, // bad
        });
        expect(healthLine(report)).toContain('lag');
        expect(report.checks.find((item) => item.what === 'restarts')?.level).toBe('warn');
    });
});
