// tests/cacheChip.test.ts —— 缓存剩余时间 chip 的界面判据（纯函数）。
//
// 判据：
//   · 没有 cache（无请求 / 后端没给）= 不画；
//   · 三档：ok（还早）/ warn（剩 ≤ TTL×0.25 或后端标 expiring）/ bad（expired 或 remaining ≤ 0）；
//   · 文案：未过期 `缓存剩 ~N 分`（向上取整）；过期 `缓存已过期`；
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

    it('过期：bad + 「缓存已过期」+ remainingMs 0', () => {
        const view = cacheChipViewOf(
            cacheOf({ expired: true, expiresAt: NOW - 5 * MIN, idleMs: 45 * MIN, missExtraCost: 0.03, missMultiple: 50 }),
            NOW,
        );
        expect(view?.tone).toBe('bad');
        expect(view?.label).toBe('缓存已过期');
        expect(view?.remainingMs).toBe(0);
        expect(view?.missExtraCost).toBeCloseTo(0.03, 6);
        expect(view?.missMultiple).toBe(50);
    });

    it('expiresAt 已过（即使 expired 字段还是 false）⇒ 也按过期算', () => {
        const view = cacheChipViewOf(cacheOf({ expiresAt: NOW - 1 }), NOW);
        expect(view?.tone).toBe('bad');
    });
});
