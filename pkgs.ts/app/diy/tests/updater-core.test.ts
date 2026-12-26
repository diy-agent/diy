import { describe, expect, it } from 'vitest';

import { applyUpdaterEvent, dueForCheck, isIdleActivity, type UpdaterStatus } from '../src/updater-core';

const base: UpdaterStatus = { phase: 'idle', currentVersion: '0.1.2' };

describe('自动更新状态机', () => {
    it('检查 → 有新版本 → 下载 → 下载完', () => {
        let s = applyUpdaterEvent(base, { type: 'check-start' });
        expect(s.phase).toBe('checking');

        s = applyUpdaterEvent(s, { type: 'available', version: '0.1.3' });
        expect(s).toMatchObject({ phase: 'available', latestVersion: '0.1.3', currentVersion: '0.1.2' });

        s = applyUpdaterEvent(s, { type: 'download-start' });
        expect(s).toMatchObject({ phase: 'downloading', progress: 0 });

        s = applyUpdaterEvent(s, { type: 'download-progress', percent: 42.6 });
        expect(s.progress).toBe(43);

        s = applyUpdaterEvent(s, { type: 'download-progress', percent: 150 });
        expect(s.progress).toBe(100);

        s = applyUpdaterEvent(s, { type: 'downloaded' });
        expect(s.phase).toBe('downloaded');
        expect(s.latestVersion).toBe('0.1.3');
    });

    it('已是最新：回到 idle 并清掉旧版本号', () => {
        const available: UpdaterStatus = { phase: 'available', currentVersion: '0.1.2', latestVersion: '0.1.3' };
        const s = applyUpdaterEvent(available, { type: 'not-available' });
        expect(s).toEqual({ phase: 'idle', currentVersion: '0.1.2' });
    });

    it('安装要等轮末：downloaded → waiting-for-turn → installing', () => {
        let s = applyUpdaterEvent(base, { type: 'available', version: '0.1.3' });
        s = applyUpdaterEvent(s, { type: 'downloaded' });
        s = applyUpdaterEvent(s, { type: 'wait-for-turn' });
        expect(s.phase).toBe('waiting-for-turn');
        s = applyUpdaterEvent(s, { type: 'install-start' });
        expect(s.phase).toBe('installing');
    });

    it('出错记下原因；下一次开始会清掉旧 error', () => {
        let s = applyUpdaterEvent(base, { type: 'error', message: 'boom' });
        expect(s).toMatchObject({ phase: 'error', error: 'boom' });
        s = applyUpdaterEvent(s, { type: 'check-start' });
        expect(s.phase).toBe('checking');
        expect(s.error).toBeUndefined();
    });
});

describe('/api/idle 判据', () => {
    it('running=0 且 queued=0 才算空闲（后台 jobs 不挡）', () => {
        expect(isIdleActivity({ running: 0, queued: 0, jobs: 2 })).toBe(true);
        expect(isIdleActivity({ running: 1, queued: 0, jobs: 0 })).toBe(false);
        expect(isIdleActivity({ running: 0, queued: 1, jobs: 0 })).toBe(false);
    });

    it('畸形 / 缺失回包一律当「不空」（宁可不退也不打断轮）', () => {
        expect(isIdleActivity(null)).toBe(false);
        expect(isIdleActivity({})).toBe(false);
        expect(isIdleActivity({ running: '0' })).toBe(false);
    });
});

describe('检查节奏', () => {
    it('从没检查过 → 立即该查；不足 24h → 不查；到点 → 查', () => {
        const day = 24 * 60 * 60 * 1000;
        expect(dueForCheck(undefined, 1000)).toBe(true);
        expect(dueForCheck(1000, 1000 + day - 1)).toBe(false);
        expect(dueForCheck(1000, 1000 + day)).toBe(true);
    });
});
