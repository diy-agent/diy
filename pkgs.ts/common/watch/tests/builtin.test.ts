// builtin.test.ts —— 通用内置规则 clockGapRule（睡眠 / 时钟跳变）。
import { describe, expect, it } from 'vitest';

import { clockGapRule, createWatcher, type WatchRuleContext } from '../src/index';

const ctx = (over: Partial<WatchRuleContext> = {}): WatchRuleContext => ({
    now: 10_000_000,
    watcher: 'w',
    everyMs: 1000,
    sinceLastScanMs: 1000,
    ...over,
});

describe('clockGapRule', () => {
    it('正常间隔 / 首次扫描（null）不报', () => {
        const rule = clockGapRule({ thresholdMs: 10_000 });
        expect(rule.check(null, ctx({ sinceLastScanMs: null }))).toEqual([]);
        expect(rule.check(null, ctx({ sinceLastScanMs: 5000 }))).toEqual([]);
        // 阈值 = max(thresholdMs, everyMs*3)
        expect(rule.check(null, ctx({ everyMs: 5000, sinceLastScanMs: 14_000 }))).toEqual([]);
    });

    it('间隔远超阈值 → clock-gap（带证据）', () => {
        const rule = clockGapRule({ thresholdMs: 10_000 });
        const findings = rule.check(null, ctx({ sinceLastScanMs: 3_600_000 }));
        expect(findings).toHaveLength(1);
        const finding = findings[0];
        expect(finding?.kind).toBe('clock-gap');
        expect(finding?.key).toBe('w:clock-gap');
        expect(finding?.severity).toBe('warn');
        expect(finding?.evidence).toEqual({
            sinceLastScanMs: 3_600_000,
            everyMs: 1000,
            thresholdMs: 10_000,
        });
    });

    it('watcher 接起来：长间隔报一次，下一轮正常扫描消解', async () => {
        let now = 10_000_000;
        const seen: string[] = [];
        const resolved: string[] = [];
        const watched = createWatcher<null>({
            name: 'wake',
            everyMs: 1000,
            now: () => now,
            readSnapshot: () => null,
            rules: [clockGapRule({ thresholdMs: 10_000 })],
            onFinding: (finding) => {
                seen.push(finding.kind);
            },
            onResolved: (finding) => {
                resolved.push(finding.kind);
            },
        });

        const first = await watched.scanOnce(); // 首次扫描：sinceLastScanMs=null
        expect(first.findings).toEqual([]);

        now += 3_600_000; // 睡了 1 小时
        const woke = await watched.scanOnce();
        expect(woke.findings.map((f) => f.kind)).toEqual(['clock-gap']);
        expect(seen).toEqual(['clock-gap']);

        now += 1000; // 下一轮正常
        const after = await watched.scanOnce();
        expect(after.findings).toEqual([]);
        expect(resolved).toEqual(['clock-gap']);
    });
});
