import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { pruneDebugLogs, DEBUG_LOG_KEEP_DAYS } from '../server/retention';

/** 造一个假的数据根：`log/profile` 与 `log/request` 各放几个文件 */
function homeWith(profile: readonly string[], request: readonly string[]): string {
    const home = mkdtempSync(join(tmpdir(), 'retention-'));
    mkdirSync(join(home, 'log', 'profile'), { recursive: true });
    mkdirSync(join(home, 'log', 'request'), { recursive: true });
    for (const name of profile) writeFileSync(join(home, 'log', 'profile', name), 'x');
    for (const name of request) writeFileSync(join(home, 'log', 'request', name), 'x');
    return home;
}

describe('调试产物的保留期（u243）', () => {
    it('超过保留期的 profile 与 request 被删，保留期内的留着', async () => {
        const home = homeWith(
            ['cpu-2026-12-01T10-00-00.000+0800.cpuprofile', 'cpu-2026-12-10T10-00-00.000+0800.cpuprofile'],
            ['2026-12-01.jsonl.zst', '2026-12-01.idx.jsonl', '2026-12-10.jsonl.zst', '2026-12-10.idx.jsonl'],
        );
        // 现在 = 2026-12-11 12:00；缺省保留 7 天 ⇒ 12-04 之前（含）都过期
        const now = new Date(2026, 11, 11, 12, 0, 0).getTime();
        const result = await pruneDebugLogs({
            keepMs: DEBUG_LOG_KEEP_DAYS * 24 * 60 * 60 * 1000,
            home,
            now: () => now,
        });

        expect(result.removed).toBe(3);
        expect(readdirSync(join(home, 'log', 'profile')).sort()).toEqual([
            'cpu-2026-12-10T10-00-00.000+0800.cpuprofile',
        ]);
        expect(readdirSync(join(home, 'log', 'request')).sort()).toEqual([
            '2026-12-10.idx.jsonl',
            '2026-12-10.jsonl.zst',
        ]);
    });

    it('不认识的文件名一律不动（宁可留着，也不按猜的判据删）', async () => {
        const home = homeWith(['notes.txt', 'cpu-old.cpuprofile'], ['README.md', '2026-12-01.jsonl.zst']);
        const now = new Date(2026, 11, 11, 12, 0, 0).getTime();
        const before = {
            profile: readdirSync(join(home, 'log', 'profile')).sort(),
            request: readdirSync(join(home, 'log', 'request')).sort(),
        };
        const result = await pruneDebugLogs({
            keepMs: DEBUG_LOG_KEEP_DAYS * 24 * 60 * 60 * 1000,
            home,
            now: () => now,
        });
        expect(result.removed).toBe(1); // 只有 2026-12-01.jsonl.zst（认得出日期且过期）
        expect(readdirSync(join(home, 'log', 'profile')).sort()).toEqual(before.profile);
        expect(readdirSync(join(home, 'log', 'request'))).toEqual(['README.md']);
        expect(existsSync(join(home, 'log', 'request', 'README.md'))).toBe(true);
    });

    it('目录不存在时安静返回 0，不抛', async () => {
        const home = mkdtempSync(join(tmpdir(), 'retention-empty-'));
        expect(await pruneDebugLogs({ keepMs: DEBUG_LOG_KEEP_DAYS * 24 * 60 * 60 * 1000, home })).toEqual({
            removed: 0,
            bytes: 0,
        });
    });

    it('保留期可配（keepMs）', async () => {
        const home = homeWith([], ['2026-12-09.jsonl.zst']);
        const now = new Date(2026, 11, 11, 12, 0, 0).getTime();
        // 留 1 天 ⇒ 12-09 那份过期
        expect((await pruneDebugLogs({ home, keepMs: 24 * 60 * 60 * 1000, now: () => now })).removed).toBe(1);
        expect(DEBUG_LOG_KEEP_DAYS).toBeGreaterThan(0);
    });
});
