// @vitest-environment happy-dom
// triggerConditions.test.tsx —— 压缩面板的触发条件区（Work #357 u2–u4）。
//
// 锁：命中率降幅默认只提示不自动压；「缓存失效多花钱」按天小图（30 天，阈值 10%）
// 能画出来 + 汇总行给「多花 $ / 总花费 $ = 占比」；超过阈值时显示「已超阈值」。

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import type { CompactTriggerSnapshot } from '@diy-agent/chat-core';

import { TriggerConditions } from '../src/components/TriggerConditions';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const triggers: CompactTriggerSnapshot = {
    watermark: { usedTokens: 100_000, triggerTokens: 900_000, windowTokens: 1_000_000, ceilingRatio: 0.9 },
    cacheTtl: { idleMs: 60_000, ttlMs: 1_000_000, ttlSource: 'estimated', tokens: 100_000, minTokens: 100_000 },
    cacheHitDrop: { missProb: 0.25, threshold: 0.1, tokens: 100_000, minTokens: 100_000, auto: false },
    cacheWaste: {
        windowDays: 30,
        failRatio: 0.5,
        threshold: 0.1,
        days: [
            { date: '2027-01-01', requests: 10, failed: 3, extraUsd: 0.9, costUsd: 5, ratio: 0.18 },
            { date: '2027-01-02', requests: 5, failed: 0, extraUsd: 0, costUsd: 3, ratio: 0 },
        ],
        total: { requests: 15, failed: 3, extraUsd: 0.9, costUsd: 8, ratio: 0.1125 },
        over: true,
    },
};

async function render(node: React.ReactNode): Promise<HTMLElement> {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
        root.render(node);
    });
    return container;
}

describe('TriggerConditions', () => {
    it('命中率降幅默认只提示（auto=false）；缓存多花钱按天图 + 汇总行', async () => {
        const container = await render(<TriggerConditions triggers={triggers} />);
        const text = container.textContent ?? '';
        expect(text).toContain('只提示，不自动压');
        expect(text).toContain('缓存失效多花钱（按天）');
        expect(text).toContain('已超阈值');
        expect(text).toContain('近 30 天失效多花 $0.900 ÷ 总花费 $8.00 = 11.3%（阈值 10.0%）');
        // 两天 → 两根柱（一天超阈值 chart-2、一天 0 比例仍有一根）
        expect(container.querySelectorAll('[data-testid="compact-cache-waste"] rect').length).toBe(2);
        const titles = Array.from(container.querySelectorAll('title')).map((node) => node.textContent ?? '');
        expect(titles.some((title) => title.includes('2027-01-01'))).toBe(true);
    });

    it('auto=true 时不再写「只提示」', async () => {
        const container = await render(
            <TriggerConditions
                triggers={{
                    ...triggers,
                    cacheHitDrop: { ...triggers.cacheHitDrop, auto: true },
                    cacheWaste: undefined,
                }}
            />,
        );
        const text = container.textContent ?? '';
        expect(text).toContain('自动压缩：开');
        expect(text).not.toContain('只提示，不自动压');
        expect(text).not.toContain('缓存失效多花钱（按天）');
    });
});
