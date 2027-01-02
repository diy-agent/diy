// context-guard.test.ts —— 压缩触发判定（Work #350：发请求前统一判定，不再有轮内折叠视图）。
import { describe, expect, it } from 'vitest';

import {
    CACHE_COMPACT_MIN_TOKENS,
    CACHE_HIT_DROP_TARGET_FAIL_RATE,
    cacheExpiredTriggerOf,
    estimateMessagesTokens,
    foldToolText,
    shouldCompact,
} from '@diy-agent/agent';

describe('cacheExpiredTriggerOf', () => {
    it('idle ≥ TTL 且上下文够大才触发', () => {
        expect(cacheExpiredTriggerOf({ cacheTtlMs: 1000, idleMs: 999, totalTokens: 1 })).toBe(false);
        expect(cacheExpiredTriggerOf({ cacheTtlMs: 1000, idleMs: 1000, totalTokens: 1 })).toBe(false);
        expect(cacheExpiredTriggerOf({ cacheTtlMs: 1000, idleMs: 1000, totalTokens: 1, minTokens: 1 })).toBe(true);
        expect(
            cacheExpiredTriggerOf({ cacheTtlMs: 1000, idleMs: 1000, totalTokens: CACHE_COMPACT_MIN_TOKENS }),
        ).toBe(true);
    });

    it('TTL 未知 / ≤0 不触发', () => {
        expect(cacheExpiredTriggerOf({ idleMs: 100000, totalTokens: 1_000_000 })).toBe(false);
        expect(cacheExpiredTriggerOf({ cacheTtlMs: 0, idleMs: 100000, totalTokens: 1_000_000 })).toBe(false);
    });
});

describe('shouldCompact', () => {
    it('水位：used ≥ 窗口 × ceilingRatio（缺省 0.90）', () => {
        const d = shouldCompact({ usedTokens: 900, windowTokens: 1000 });
        expect(d.trigger).toBe('context-watermark');
        expect(d.reasonCode).toBe('context-watermark');
        expect(d.data.usedTokens).toBe(900);
        expect(d.data.triggerTokens).toBe(900);
        expect(shouldCompact({ usedTokens: 899, windowTokens: 1000 }).trigger).toBeNull();
    });

    it('窗口未知 ⇒ 不触发（不猜数）', () => {
        expect(shouldCompact({ usedTokens: 999_999, windowTokens: null }).trigger).toBeNull();
    });

    it('缓存 TTL：idle ≥ TTL 且 tokens ≥ 100k → cache-ttl（estimated / fallback 看数据）', () => {
        const d = shouldCompact({
            usedTokens: 10,
            windowTokens: null,
            idleMs: 1000,
            cacheTtlMs: 1000,
            cacheTokens: CACHE_COMPACT_MIN_TOKENS,
            cacheTtlSource: 'fallback',
        });
        expect(d.trigger).toBe('cache-ttl');
        expect(d.reasonCode).toBe('cache-ttl-fallback');
        expect(d.data.ttlSource).toBe('fallback');
        const est = shouldCompact({
            usedTokens: 10,
            windowTokens: null,
            idleMs: 1000,
            cacheTtlMs: 1000,
            cacheTokens: CACHE_COMPACT_MIN_TOKENS,
        });
        expect(est.reasonCode).toBe('cache-ttl-estimated');
    });

    it('命中率降幅：期望 miss ≥ 阈值（0.1）且 ≥ 100k → cache-hit-drop', () => {
        const d = shouldCompact({
            usedTokens: 10,
            windowTokens: null,
            cacheTokens: CACHE_COMPACT_MIN_TOKENS,
            cacheHitMissProb: CACHE_HIT_DROP_TARGET_FAIL_RATE,
        });
        expect(d.trigger).toBe('cache-hit-drop');
        expect(d.data.missProb).toBe(CACHE_HIT_DROP_TARGET_FAIL_RATE);
        expect(
            shouldCompact({
                usedTokens: 10,
                windowTokens: null,
                cacheTokens: CACHE_COMPACT_MIN_TOKENS,
                cacheHitMissProb: 0.05,
            }).trigger,
        ).toBeNull();
    });

    it('优先级：水位 > 缓存 TTL > 命中率降幅', () => {
        const d = shouldCompact({
            usedTokens: 1000,
            windowTokens: 1000,
            idleMs: 9999,
            cacheTtlMs: 1,
            cacheTokens: 200_000,
            cacheHitMissProb: 0.9,
        });
        expect(d.trigger).toBe('context-watermark');
    });

    it('ceilingRatio 可配', () => {
        expect(shouldCompact({ usedTokens: 500, windowTokens: 1000, ceilingRatio: 0.5 }).trigger).toBe(
            'context-watermark',
        );
        expect(shouldCompact({ usedTokens: 499, windowTokens: 1000, ceilingRatio: 0.5 }).trigger).toBeNull();
    });
});

describe('estimateMessagesTokens', () => {
    it('按 CJK 1 字 1 token / 其余 4 字符 1 token 估（空数组 = 0）', () => {
        expect(estimateMessagesTokens([])).toBe(0);
        expect(
            estimateMessagesTokens([{ role: 'user', content: JSON.stringify({ a: '你好' }) }]),
        ).toBeGreaterThan(0);
    });
});

describe('foldToolText（history.messages toolView folded 用）', () => {
    it('正文很短 ⇒ 不折（null）', () => {
        expect(foldToolText('short')).toBeNull();
    });

    it('长正文 ⇒ 留头 200 + 尾 200 + marker', () => {
        const body = 'x'.repeat(3000);
        const out = foldToolText(body);
        expect(out).not.toBeNull();
        expect(out!.length).toBeLessThan(body.length);
        expect(out!).toContain('已省略');
    });

    it('带 bash YAML 头 ⇒ 头保留，只折正文并写 truncated', () => {
        const text = '---\nok: true\nexit_code: 0\ntruncated: false\n---\n' + 'y'.repeat(3000);
        const out = foldToolText(text);
        expect(out).not.toBeNull();
        expect(out!).toContain('ok: true');
        expect(out!).toContain('truncated:');
    });
});
