// maintenance.test.ts —— 系统维护任务调度器（#136）：周期 / 手动 / 停止 / 忙时让路 / 配置与记录落盘。
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
    createMaintenanceScheduler,
    DEFAULT_BUSY_BUDGET_MS,
    DEFAULT_DEFER_LIMIT,
    DEFAULT_DEFER_MS,
    DEFAULT_KEEP_RUNS,
    type MaintenanceTaskDef,
} from '../server/maintenance';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const silent = { info: () => undefined, warn: () => undefined };

describe('#136 系统维护任务调度器', () => {
    it('启动不立刻跑：首次自动运行延后 initialDelayMs；跑完记一条 schedule 记录并按周期排下一次', async () => {
        const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
        let calls = 0;
        const task: MaintenanceTaskDef = {
            id: 't1',
            title: '任务一',
            desc: '',
            defaultIntervalHours: 24,
            initialDelayMs: 30,
            run: async () => {
                calls += 1;
                return { summary: 'ok', stats: { n: 1 } };
            },
        };
        const scheduler = createMaintenanceScheduler({
            deferMs: DEFAULT_DEFER_MS,
            deferLimit: DEFAULT_DEFER_LIMIT,
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            keepRuns: DEFAULT_KEEP_RUNS,
            home,
            tasks: [task],
            log: silent,
        });
        await scheduler.start();
        // start 只排期：这一刻一次都没跑（listen 之后不会被清理按停）
        expect(calls).toBe(0);
        const before = scheduler.list()[0];
        expect(before?.running).toBe(false);
        expect(before?.lastRun).toBeNull();
        expect(before?.nextRunAt).not.toBeNull();
        expect((before?.nextRunAt ?? 0) - Date.now()).toBeGreaterThan(0);

        await sleep(90);
        expect(calls).toBe(1);
        const after = scheduler.list()[0];
        expect(after?.lastRun?.status).toBe('ok');
        expect(after?.lastRun?.trigger).toBe('schedule');
        expect(after?.lastRun?.stats).toEqual({ n: 1 });
        // 下一次排在一个周期之后（不是马上再来一次）
        expect((after?.nextRunAt ?? 0) - Date.now()).toBeGreaterThan(60_000);
        scheduler.stop();
    });

    it('手动运行：立即返回 running 快照；停止发取消信号、记录为 cancelled；正在跑时不能重复触发', async () => {
        const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
        let aborted = false;
        const task: MaintenanceTaskDef = {
            id: 'slow',
            title: '慢任务',
            desc: '',
            defaultIntervalHours: 1,
            defaultEnabled: false,
            run: async (ctx) => {
                ctx.progress('处理中…');
                await new Promise<void>((resolve) => {
                    ctx.signal.addEventListener(
                        'abort',
                        () => {
                            aborted = true;
                            resolve();
                        },
                        { once: true },
                    );
                });
                return { summary: '已停止（部分完成）' };
            },
        };
        const scheduler = createMaintenanceScheduler({
            deferMs: DEFAULT_DEFER_MS,
            deferLimit: DEFAULT_DEFER_LIMIT,
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            keepRuns: DEFAULT_KEEP_RUNS,
            home,
            tasks: [task],
            log: silent,
        });
        await scheduler.start();
        const started = scheduler.run('slow', 'manual');
        expect(started.running).toBe(true);
        expect(started.trigger).toBe('manual');
        expect(() => scheduler.run('slow', 'manual')).toThrow(/正在运行/);
        expect(scheduler.list()[0]?.progress).toBe('处理中…');

        scheduler.stopTask('slow');
        await sleep(20);
        expect(aborted).toBe(true);
        const done = scheduler.list()[0];
        expect(done?.running).toBe(false);
        expect(done?.lastRun?.status).toBe('cancelled');
        expect(done?.recentRuns).toHaveLength(1);
        scheduler.stop();
    });

    it('配置与运行记录落盘：新调度器按 maintenance.json 生效、看得到上次运行', async () => {
        const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
        const makeTask = (): MaintenanceTaskDef => ({
            id: 't',
            title: 'T',
            desc: '',
            defaultIntervalHours: 24,
            run: async () => ({ summary: 'done' }),
        });
        const first = createMaintenanceScheduler({
            deferMs: DEFAULT_DEFER_MS,
            deferLimit: DEFAULT_DEFER_LIMIT,
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            home,
            tasks: [makeTask()],
            log: silent,
            keepRuns: 2,
        });
        await first.start();
        const updated = await first.setConfig('t', { enabled: false, intervalHours: 6 });
        expect(updated.enabled).toBe(false);
        expect(updated.nextRunAt).toBeNull();
        expect(updated.intervalHours).toBe(6);

        first.run('t', 'manual');
        await sleep(20);
        first.run('t', 'manual');
        await sleep(20);
        expect(first.list()[0]?.recentRuns).toHaveLength(2);
        await sleep(40); // 等写盘链跑完

        const raw = JSON.parse(readFileSync(join(home, 'maintenance.json'), 'utf8')) as {
            tasks: Record<string, { enabled: boolean; intervalHours: number }>;
        };
        expect(raw.tasks['t']).toEqual({ enabled: false, intervalHours: 6 });

        const second = createMaintenanceScheduler({
            deferMs: DEFAULT_DEFER_MS,
            deferLimit: DEFAULT_DEFER_LIMIT,
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            home,
            tasks: [makeTask()],
            log: silent,
            keepRuns: 2,
        });
        await second.start();
        const row = second.list()[0];
        expect(row?.enabled).toBe(false);
        expect(row?.intervalHours).toBe(6);
        expect(row?.recentRuns).toHaveLength(2);
        expect(row?.recentRuns[0]?.summary).toBe('done');
        second.stop();
        first.stop();
    });

    it('系统忙时定时触发让路：最多 deferLimit 次，之后仍跑（不会永远不跑）', async () => {
        const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
        let calls = 0;
        const task: MaintenanceTaskDef = {
            id: 'b',
            title: 'B',
            desc: '',
            defaultIntervalHours: 24,
            initialDelayMs: 5,
            run: async () => {
                calls += 1;
                return { summary: 'ok' };
            },
        };
        const scheduler = createMaintenanceScheduler({
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            keepRuns: DEFAULT_KEEP_RUNS,
            home,
            tasks: [task],
            log: silent,
            isBusy: () => true,
            deferMs: 10,
            deferLimit: 2,
        });
        await scheduler.start();
        await sleep(12);
        expect(calls).toBe(0); // 第一次到点撞上忙 → 延后
        await sleep(90);
        expect(calls).toBe(1); // 让路 2 次之后还是跑了
        scheduler.stop();
    });

    it('ctx.pause：忙时等待有预算上限（不会把任务永远卡住）', async () => {
        const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
        let waited = 0;
        const task: MaintenanceTaskDef = {
            id: 'p',
            title: 'P',
            desc: '',
            defaultIntervalHours: 1,
            defaultEnabled: false,
            run: async (ctx) => {
                const startedAt = Date.now();
                await ctx.pause();
                waited = Date.now() - startedAt;
                return { summary: 'ok' };
            },
        };
        const scheduler = createMaintenanceScheduler({
            deferLimit: DEFAULT_DEFER_LIMIT,
            keepRuns: DEFAULT_KEEP_RUNS,
            home,
            tasks: [task],
            log: silent,
            isBusy: () => true,
            deferMs: 10,
            busyBudgetMs: 25,
        });
        await scheduler.start();
        scheduler.run('p', 'manual');
        await sleep(120);
        const row = scheduler.list()[0];
        expect(row?.lastRun?.status).toBe('ok');
        expect(waited).toBeGreaterThanOrEqual(20);
        expect(waited).toBeLessThan(80);
        scheduler.stop();
    });

    it('每任务参数：行里给出定义 + 当前值；改后下一次运行 ctx.params 用新值', async () => {
        const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
        let seen: Readonly<Record<string, number>> | undefined;
        const task: MaintenanceTaskDef = {
            id: 'p1',
            title: '参数任务',
            desc: '',
            defaultIntervalHours: 1,
            defaultEnabled: false,
            params: [
                { key: 'keepDays', label: '保留天数', unit: '天', default: 7, min: 1 },
                { key: 'budgetGB', label: '体积预算', unit: 'GB', default: 5, min: 0.1 },
            ],
            run: async (ctx) => {
                seen = ctx.params;
                return { summary: 'ok' };
            },
        };
        const scheduler = createMaintenanceScheduler({
            deferMs: DEFAULT_DEFER_MS,
            deferLimit: DEFAULT_DEFER_LIMIT,
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            keepRuns: DEFAULT_KEEP_RUNS,
            home,
            tasks: [task],
            log: silent,
        });
        await scheduler.start();
        const before = scheduler.list()[0];
        expect(before?.params.map((p) => [p.key, p.label, p.unit, p.value, p.default])).toEqual([
            ['keepDays', '保留天数', '天', 7, 7],
            ['budgetGB', '体积预算', 'GB', 5, 5],
        ]);
        const updated = await scheduler.setConfig('p1', { params: { keepDays: 3 } });
        expect(updated.params.find((p) => p.key === 'keepDays')?.value).toBe(3);
        scheduler.run('p1', 'manual');
        await sleep(20);
        expect(seen).toEqual({ keepDays: 3, budgetGB: 5 });
        scheduler.stop();
    });

    it('参数校验：未声明的键 / 越界 / 非数字都报错，且开关与已有值不被改一半', async () => {
        const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
        const task: MaintenanceTaskDef = {
            id: 'p2',
            title: '参数任务',
            desc: '',
            defaultIntervalHours: 1,
            defaultEnabled: false,
            params: [{ key: 'keepDays', label: '保留天数', unit: '天', default: 7, min: 1 }],
            run: async () => ({ summary: 'ok' }),
        };
        const scheduler = createMaintenanceScheduler({
            deferMs: DEFAULT_DEFER_MS,
            deferLimit: DEFAULT_DEFER_LIMIT,
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            keepRuns: DEFAULT_KEEP_RUNS,
            home,
            tasks: [task],
            log: silent,
        });
        await scheduler.start();
        await expect(scheduler.setConfig('p2', { enabled: true, params: { nope: 1 } })).rejects.toThrow(/没有参数/);
        await expect(scheduler.setConfig('p2', { enabled: true, params: { keepDays: 0 } })).rejects.toThrow(
            /不能小于 1/,
        );
        await expect(scheduler.setConfig('p2', { params: { keepDays: Number.NaN } })).rejects.toThrow(/必须是数字/);
        const row = scheduler.list()[0];
        expect(row?.enabled).toBe(false); // 校验失败不把开关改一半
        expect(row?.params[0]?.value).toBe(7);
        scheduler.stop();
    });

    it('参数落盘：maintenance.json 写 params；新调度器读回', async () => {
        const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
        const make = (): MaintenanceTaskDef => ({
            id: 't',
            title: 'T',
            desc: '',
            defaultIntervalHours: 24,
            defaultEnabled: false,
            params: [{ key: 'keepDays', label: '保留天数', unit: '天', default: 7, min: 1 }],
            run: async () => ({ summary: 'ok' }),
        });
        const first = createMaintenanceScheduler({
            deferMs: DEFAULT_DEFER_MS,
            deferLimit: DEFAULT_DEFER_LIMIT,
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            keepRuns: DEFAULT_KEEP_RUNS,
            home,
            tasks: [make()],
            log: silent,
        });
        await first.start();
        await first.setConfig('t', { params: { keepDays: 14 } });
        await sleep(40);
        const raw = JSON.parse(readFileSync(join(home, 'maintenance.json'), 'utf8')) as {
            tasks: Record<string, { params?: Record<string, number> }>;
        };
        expect(raw.tasks['t']?.params).toEqual({ keepDays: 14 });
        const second = createMaintenanceScheduler({
            deferMs: DEFAULT_DEFER_MS,
            deferLimit: DEFAULT_DEFER_LIMIT,
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            keepRuns: DEFAULT_KEEP_RUNS,
            home,
            tasks: [make()],
            log: silent,
        });
        await second.start();
        expect(second.list()[0]?.params[0]?.value).toBe(14);
        second.stop();
        first.stop();
    });

    it('「这是啥」折叠说明（doc）：有写就原样带到行里，没写 = null', async () => {
        const home = mkdtempSync(join(tmpdir(), 'maintenance-'));
        const doc = {
            summary: '清什么',
            targets: ['表 chat_entries：删 type=reasoning 行', '文件 <home>/runs/tool/<日期>/<chatId>/'],
            example: '例：task-abc 关闭 40 天 → 删',
        };
        const tasks: MaintenanceTaskDef[] = [
            {
                id: 'with-doc',
                title: '有说明',
                desc: '',
                defaultIntervalHours: 24,
                defaultEnabled: false,
                doc,
                run: async () => ({ summary: 'ok' }),
            },
            {
                id: 'no-doc',
                title: '无说明',
                desc: '',
                defaultIntervalHours: 24,
                defaultEnabled: false,
                run: async () => ({ summary: 'ok' }),
            },
        ];
        const scheduler = createMaintenanceScheduler({
            deferMs: DEFAULT_DEFER_MS,
            deferLimit: DEFAULT_DEFER_LIMIT,
            busyBudgetMs: DEFAULT_BUSY_BUDGET_MS,
            keepRuns: DEFAULT_KEEP_RUNS,
            home,
            tasks,
            log: silent,
        });
        await scheduler.start();
        expect(scheduler.list()[0]?.doc).toEqual(doc);
        expect(scheduler.list()[1]?.doc).toBeNull();
        scheduler.stop();
    });
});
