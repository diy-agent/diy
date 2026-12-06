// flowSync.test.ts —— 「同步到最新版」按钮什么时候该出（2026-12-06，u167）。
//
// 锁的是四条边角，每一条都会在真机上表现成「按钮不对」：
//   · run 比磁盘最新还新（磁盘被回滚过）→ 不能提示「有新版」，那会把人往旧版本推；
//   · 版本未知（迁移 057 之前的存量 run）→ 不出按钮，但要留一句话解释；
//   · 读不到磁盘版本（目录没种过 / 坏了）→ 不出按钮，也不能崩；
//   · run 已结束 → 不出按钮：服务端 `pushSpec` 会拒，出个点不动的按钮等于骗人。

import { describe, expect, it } from 'vitest';

import { specSyncView } from '../src/workbench/flowSync';

describe('同步按钮的判据（u167）', () => {
    it('磁盘有更新的一版 → 出按钮，带最新版号', () => {
        expect(specSyncView({ specVersion: 1, latestSpecVersion: 3, status: 'running' })).toEqual({
            kind: 'newer',
            latest: 3,
        });
    });

    it('已经是最新 → 不出按钮（也不解释）', () => {
        expect(specSyncView({ specVersion: 3, latestSpecVersion: 3, status: 'running' })).toEqual({
            kind: 'up-to-date',
        });
    });

    it('run 比磁盘最新还新 → 不当成「有新版」（磁盘被回滚的情况）', () => {
        // 用 `!==` 判就会在这里给出「同步到 v2」，方向是往回走
        expect(specSyncView({ specVersion: 5, latestSpecVersion: 2, status: 'running' })).toEqual({
            kind: 'up-to-date',
        });
    });

    it('版本未知（存量 run）→ 不出按钮，说一句为什么', () => {
        expect(specSyncView({ specVersion: 0, latestSpecVersion: 4, status: 'running' })).toEqual({
            kind: 'unknown',
        });
    });

    it('读不到磁盘版本 → 不出按钮，也不崩', () => {
        expect(specSyncView({ specVersion: 2, status: 'pending' })).toEqual({ kind: 'up-to-date' });
        expect(specSyncView({ specVersion: 2, latestSpecVersion: 0, status: 'pending' })).toEqual({
            kind: 'up-to-date',
        });
    });

    it('已结束的 run（完成 / 取消）→ 不出按钮（服务端会拒推送）', () => {
        for (const status of ['completed', 'cancelled']) {
            expect(specSyncView({ specVersion: 1, latestSpecVersion: 9, status })).toEqual({ kind: 'terminal' });
        }
    });

    it('失败 / 搁置的 run 照样可以同步（还能救回来）', () => {
        for (const status of ['failed', 'pending', 'queued']) {
            expect(specSyncView({ specVersion: 1, latestSpecVersion: 2, status })).toEqual({
                kind: 'newer',
                latest: 2,
            });
        }
    });
});
