// boot-history.test.ts —— 启动史 / 启动风暴（2026-12-12 事故的判据）。
//
// 那次事故的形状：launchd 的 keepalive 每 21 秒 `diy2 web --restart` 一次，
// 5 小时 171 次启动，而 app 日志只留下 11 条关闭行 —— 靠日志发现不了。
// 所以这里的验收不是「有文件」，而是：
//   B1 启动史读得回、坏行不炸（这是别人的进程写的文件）
//   B2 窗口内的次数与「平均存活」算得对（风暴的核心数）
//   B3 条数封顶（不许随运行时间无限长）
//   B4 写不进去也不抛（观测不许拖垮启动）

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    BOOT_HISTORY_LIMIT,
    STORM_BAD_COUNT,
    STORM_WARN_COUNT,
    bootHistoryPath,
    parseBoots,
    readBoots,
    recordBoot,
    STORM_WINDOW_MS,
    restartStats,
    stormOf,
} from '../server/boot-history';

let home: string;

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'diy2-boot-'));
});

afterEach(() => {
    rmSync(home, { recursive: true, force: true });
});

describe('parseBoots', () => {
    it('坏行 / 缺字段跳过，不炸', () => {
        const text = [
            '{"at":1000,"pid":10}',
            'not json',
            '',
            '{"pid":11}', // 缺 at
            'null',
            '{"at":2000,"pid":12,"parent":"node web"}',
        ].join('\n');
        expect(parseBoots(text)).toEqual([
            { at: 1000, pid: 10 },
            { at: 2000, pid: 12, parent: 'node web' },
        ]);
    });
});

describe('stormOf', () => {
    it('窗口内计数 + 平均存活（相邻两次启动的间隔）', () => {
        const now = 1_000_000;
        const boots = [
            { at: now - 40_000, pid: 1 },
            { at: now - 20_000, pid: 2 },
            { at: now, pid: 3 },
        ];
        const stats = stormOf(boots, now, 10 * 60_000);
        expect(stats.count).toBe(3);
        expect(stats.avgUptimeMs).toBe(20_000);
        expect(stats.lastAt).toBe(now);
    });

    it('窗口外的旧启动不算；只有一次时没有平均存活', () => {
        const now = 1_000_000;
        const stats = stormOf(
            [
                { at: now - 3 * 60 * 60_000, pid: 1 }, // 3 小时前
                { at: now, pid: 2 },
            ],
            now,
            10 * 60_000,
        );
        expect(stats.count).toBe(1);
        expect(stats.avgUptimeMs).toBeUndefined();
    });

    it('乱序输入按时间排序；空表 count=0', () => {
        const now = 1_000_000;
        const stats = stormOf(
            [
                { at: now, pid: 3 },
                { at: now - 30_000, pid: 1 },
                { at: now - 15_000, pid: 2 },
            ],
            now,
            STORM_WINDOW_MS,
        );
        expect(stats.count).toBe(3);
        expect(stats.lastAt).toBe(now);
        expect(stats.avgUptimeMs).toBe(15_000);
        expect(stormOf([], now, STORM_WINDOW_MS).count).toBe(0);
    });

    it('阈值与 health 用的是同一组常量（风暴门槛不许两处各写一份）', () => {
        expect(STORM_WARN_COUNT).toBeLessThan(STORM_BAD_COUNT);
        const now = 1_000_000;
        const boots = Array.from({ length: STORM_BAD_COUNT }, (_, index) => ({
            at: now - (STORM_BAD_COUNT - index) * 21_000,
            pid: index,
        }));
        expect(stormOf(boots, now, STORM_WINDOW_MS).count).toBe(STORM_BAD_COUNT);
    });
});

describe('recordBoot / readBoots', () => {
    it('追加一行；重启后读得回（含父命令）', async () => {
        expect(await recordBoot(home, { at: 1000, pid: 11, parent: 'bash -c sleep 20' })).toBe(true);
        const boots = await readBoots(home);
        expect(boots).toEqual([{ at: 1000, pid: 11, parent: 'bash -c sleep 20' }]);
        expect(readFileSync(bootHistoryPath(home), 'utf8').trim().split('\n')).toHaveLength(1);
        // 第二次启动是**追加**（不是整文件重写）：两个进程同时启动也不丢条目
        expect(await recordBoot(home, { at: 2000, pid: 12 })).toBe(true);
        expect((await readBoots(home)).map((item) => item.pid)).toEqual([11, 12]);
    });

    it(`条数封顶 ${BOOT_HISTORY_LIMIT}（风暴时也不许无限长）`, async () => {
        for (let index = 0; index < BOOT_HISTORY_LIMIT + 5; index++) {
            await recordBoot(home, { at: index, pid: index });
        }
        const boots = await readBoots(home);
        expect(boots).toHaveLength(BOOT_HISTORY_LIMIT);
        expect(boots[0]!.at).toBe(5); // 最早的 5 条被裁掉
    });

    it('文件不在 / 目录不可写都不抛（观测旁路）', async () => {
        expect(await readBoots(home)).toEqual([]);
        // `<home>` 是个普通文件 → 里面的 log/ 建不出来
        const blocked = join(home, 'blocked');
        writeFileSync(blocked, 'x');
        // 写不进去要**如实返回 false**（入口据此 warn），但绝不抛
        await expect(recordBoot(blocked, { at: 1, pid: 1 })).resolves.toBe(false);
    });
});

describe('restartStats', () => {
    it('读文件 + 算窗口统计（health / metrics 共用这一个入口）', async () => {
        const now = Date.now();
        mkdirSync(join(home, 'log'), { recursive: true });
        writeFileSync(
            bootHistoryPath(home),
            `${JSON.stringify({ at: now - 21_000, pid: 1 })}\n${JSON.stringify({ at: now, pid: 2 })}\n`,
        );
        const stats = await restartStats(home, now);
        expect(stats.count).toBe(2);
        expect(stats.avgUptimeMs).toBe(21_000);
    });
});
