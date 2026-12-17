// @vitest-environment happy-dom
// costForecastChart.test.tsx —— 上下文面板的预估小图：历史折线 + 压缩/不压缩两根区间竖线。
//
// 2026-12-17 用户：要在历史花费曲线上标注「压缩 / 不压缩」的预估。
// 锁三件：折线画了、两根预估都有标签与区间 title、没有历史时也能渲染（不死、说清没数据）。

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { CostForecastChart } from '../src/components/CostForecastChart';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

async function renderChart(history: Array<{ at: number; cost: number }>): Promise<HTMLElement> {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
        root.render(
            <CostForecastChart
                history={history}
                compress={{ tokens: 50_000, cached: 0.0003, uncached: 0.016 }}
                noCompress={{ tokens: 300_000, cached: 0.0018, uncached: 0.092 }}
                compressLabel="摘要压缩"
            />,
        );
    });
    return container;
}

describe('CostForecastChart', () => {
    it('历史折线 + 压缩/不压缩两根区间竖线（带标签与区间 title）', async () => {
        const container = await renderChart([
            { at: 1, cost: 0.1 },
            { at: 2, cost: 0.02 },
            { at: 3, cost: 0.05 },
        ]);
        expect(container.querySelector('svg')).not.toBeNull();
        // 历史折线一条（数学上的 path）+ 基线 + 两根预估竖线
        expect(container.querySelectorAll('path').length).toBe(1);
        expect(container.querySelectorAll('line').length).toBe(3);
        const text = container.textContent ?? '';
        expect(text).toContain('摘要压缩');
        expect(text).toContain('不压缩');
        expect(text).toContain('最近 3 轮');
        const titles = Array.from(container.querySelectorAll('title')).map((node) => node.textContent ?? '');
        expect(titles.some((title) => title.startsWith('摘要压缩 ≈'))).toBe(true);
        expect(titles.some((title) => title.startsWith('不压缩 ≈'))).toBe(true);
    });

    it('没有历史花费：仍画两根预估，不崩', async () => {
        const container = await renderChart([]);
        expect(container.querySelector('svg')).not.toBeNull();
        expect(container.querySelectorAll('path').length).toBe(0);
        expect(container.textContent).toContain('还没有历史花费');
        expect(container.querySelectorAll('title').length).toBe(2);
    });
});
