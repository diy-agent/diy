// tests/cacheChip.test.ts —— 缓存剩余时间 chip 的界面判据（纯函数）。
//
// 判据（#321 §4.5）：
//   · 没有 cache（无请求 / 后端没给）= 不画；
//   · ttlSource = fallback（无历史数据时的 24h 兜底）= 不画；
//   · 不再有「缓存已过期」文案 / 红色告警；只剩 ok（muted）/ warn（剩 ≤ TTL×0.25 或后端标 expiring）；
//   · 文案：`缓存剩 ~N 分`（向上取整）；剩 0 时 `缓存剩 ~0 分`；
//   · 分钟数：idle 向下取整、ttl 四舍五入到分钟。

import { describe, expect, it } from 'vitest';

import type { SessionCacheState } from '@diy-agent/chat-core';

import { cacheChipViewOf } from '../src/cacheChip';

const MIN = 60_000;
const NOW = 1_800_000_000_000;

function cacheOf(partial: Partial<SessionCacheState>): SessionCacheState {
    return {
        idleMs: 10 * MIN,
        ttlMs: 40 * MIN,
        ttlSource: 'estimated',
        expiresAt: NOW + 30 * MIN,
        expired: false,
        expiring: false,
        ...partial,
    };
}

describe('cacheChipViewOf', () => {
    it('没有 cache ⇒ undefined（不画）', () => {
        expect(cacheChipViewOf(undefined, NOW)).toBeUndefined();
    });

    it('兜底 TTL（fallback）⇒ undefined（不画，避免误导）', () => {
        expect(
            cacheChipViewOf(cacheOf({ ttlSource: 'fallback', ttlMs: 24 * 60 * MIN, expiresAt: NOW + 24 * 60 * MIN }), NOW),
        ).toBeUndefined();
    });

    it('还早：ok，文案「缓存剩 ~N 分」（向上取整）', () => {
        const view = cacheChipViewOf(cacheOf({ expiresAt: NOW + 12 * MIN + 1000 }), NOW);
        expect(view?.tone).toBe('ok');
        expect(view?.label).toBe('缓存剩 ~13 分');
        expect(view?.idleMin).toBe(10);
        expect(view?.ttlMin).toBe(40);
    });

    it('剩 ≤ TTL×0.25（40m → 10m）⇒ warn', () => {
        const view = cacheChipViewOf(cacheOf({ expiresAt: NOW + 8 * MIN, idleMs: 32 * MIN }), NOW);
        expect(view?.tone).toBe('warn');
        expect(view?.label).toBe('缓存剩 ~8 分');
    });

    it('后端标 expiring ⇒ warn', () => {
        const view = cacheChipViewOf(cacheOf({ expiring: true, expiresAt: NOW + 9 * MIN }), NOW);
        expect(view?.tone).toBe('warn');
    });

    it('到点（expired）不再写「缓存已过期」、不再有 bad 红色态：仍只是「缓存剩 ~0 分」', () => {
        const view = cacheChipViewOf(
            cacheOf({
                expired: true,
                expiresAt: NOW - 5 * MIN,
                idleMs: 45 * MIN,
                missExtraCost: 0.03,
                missMultiple: 50,
            }),
            NOW,
        );
        expect(view?.tone).toBe('ok');
        expect(view?.label).toBe('缓存剩 ~0 分');
        expect(view?.label).not.toContain('过期');
        expect(view?.remainingMs).toBe(0);
        // 数据仍带着（供排障/扩展），只是不再当告警文案
        expect(view?.missExtraCost).toBeCloseTo(0.03, 6);
        expect(view?.missMultiple).toBe(50);
    });

    it('expiresAt 已过（即使 expired 字段还是 false）⇒ 也按到点算（不是 bad）', () => {
        const view = cacheChipViewOf(cacheOf({ expiresAt: NOW - 1 }), NOW);
        expect(view?.tone).toBe('ok');
        expect(view?.label).toBe('缓存剩 ~0 分');
    });
});
