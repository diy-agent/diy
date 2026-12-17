// @vitest-environment happy-dom
// costForecastChart.test.tsx —— 上下文面板的预估柱状图：历史每请求一根柱 + 压缩成本/压缩后两根虚柱。
//
// 2026-12-17 用户：柱状图，每个请求一根柱、标注金额坐标、hover 显示实际花费明细，
// 末尾两根虚柱 = 压缩成本预估（单值，不画区间）与压缩后成本预估；不再展示不压缩。
// 锁：历史柱数 = 请求数、纵轴有 $ 刻度、hover 出明细、两根单值虚柱、没有请求时也能渲染。

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import { CostForecastChart, requestCostPoints } from '../src/components/CostForecastChart';
import type { TurnRequestView } from '../src/components/TraceLedger';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function requestRow(over: Partial<TurnRequestView> & { id: number; at: number; cost: number | null }): TurnRequestView {
    return {
        chatId: 'c',
        botId: 'b',
        turn: 1,
        turnId: 't1',
        step: 1,
        kind: 'main',
        modelKey: 'aug@opencode-go/deepseek-v4.1-flash',
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        durationMs: 500,
        status: 'ok',
        finishReason: 'stop',
        ...over,
    };
}

const rows: TurnRequestView[] = [
    requestRow({ id: 3, at: 3, cost: 0.05, turn: 2, step: 1, inputTokens: 5000, outputTokens: 300 }),
    requestRow({ id: 1, at: 1, cost: 0.1, turn: 1, step: 1, inputTokens: 8000, outputTokens: 500 }),
    requestRow({ id: 2, at: 2, cost: 0.02, turn: 1, step: 2, inputTokens: 2000, outputTokens: 100 }),
    requestRow({ id: 4, at: 4, cost: null, turn: 2, step: 2 }),
];

async function renderChart(
    points: ReturnType<typeof requestCostPoints>,
    useCached = true,
): Promise<HTMLElement> {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
        root.render(
            <CostForecastChart
                requests={points}
                compress={{ tokens: 120_000, cached: 0.0007, uncached: 0.036 }}
                after={{ tokens: 30_000, cached: 0.0002, uncached: 0.009 }}
                optionLabel="摘要"
                useCached={useCached}
            />,
        );
    });
    return container;
}

describe('CostForecastChart', () => {
    it('requestCostPoints：按时间升序、滤掉无金额 / 含 modelKey 等明细', () => {
        const points = requestCostPoints(rows);
        expect(points.map((point) => point.id)).toEqual([1, 2, 3]);
        expect(points[0]?.inputTokens).toBe(8000);
    });

    it('柱状图：每请求一根历史柱、纵轴 $ 刻度、两根单值虚柱（压缩成本 / 压缩后）', async () => {
        const container = await renderChart(requestCostPoints(rows));
        expect(container.querySelector('svg')).not.toBeNull();
        // 每请求一根柱（3 个有金额的请求 → 3 根 fill-chart-1 柱）
        expect(container.querySelectorAll('rect.fill-chart-1').length).toBe(3);
        // 纵轴金额刻度（含 $0 与最大值 $0.100）
        const text = container.textContent ?? '';
        expect(text).toContain('$0');
        expect(text).toContain('$0.100');
        // 两根虚柱：压缩成本 / 压缩后；「不压缩」不再画
        expect(text).toContain('压缩成本');
        expect(text).toContain('压缩后');
        expect(text).not.toContain('不压缩');
        const titles = Array.from(container.querySelectorAll('title')).map((node) => node.textContent ?? '');
        expect(titles.some((title) => title.includes('压缩成本'))).toBe(true);
        expect(titles.some((title) => title.includes('压缩后'))).toBe(true);
        // 单值柱高（不是区间）：title 里是单个金额，无「~」；默认有缓存
        const compressTitle = titles.find((title) => title.includes('压缩成本'));
        expect(compressTitle).toContain('有缓存');
        expect(compressTitle).toContain('$0.0007');
        expect(compressTitle).not.toContain('~');
        // 概览行已删（用户：「这个也删了」）；明细改由挂子的 title 提供
        expect(text).not.toContain('最近 3 个请求');
    });

    it('无缓存：柱子的单值换 uncached 档', async () => {
        const container = await renderChart(requestCostPoints(rows), false);
        const titles = Array.from(container.querySelectorAll('title')).map((node) => node.textContent ?? '');
        const compressTitle = titles.find((title) => title.includes('压缩成本'));
        expect(compressTitle).toContain('无缓存');
        expect(compressTitle).toContain('$0.036');
    });

    it('历史柱 hover tooltip（title）：显示实际花费明细（输入/输出/金额）', async () => {
        const container = await renderChart(requestCostPoints(rows));
        const titles = Array.from(container.querySelectorAll('title')).map((node) => node.textContent ?? '');
        const first = titles.find((title) => title.includes('#1.1'));
        expect(first).toBeDefined();
        expect(first).toContain('输入 8.0k');
        expect(first).toContain('输出 500');
        expect(first).toContain('$0.100');
    });

    it('hover 浮层：历史柱显示实际价格，预估柱显示当前档位预估价格', async () => {
        const container = await renderChart(requestCostPoints(rows));
        const historyBar = container.querySelector('rect.fill-chart-1');
        expect(historyBar).not.toBeNull();
        await act(async () => {
            historyBar!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        });
        expect(container.textContent).toContain('$0.100 · ');
        expect(container.textContent).toContain('输入 8.0k');

        // 预估柱（有缓存）：显示 cached 档价格
        const forecastBar = container.querySelector('rect.fill-chart-2');
        expect(forecastBar).not.toBeNull();
        await act(async () => {
            forecastBar!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        });
        expect(container.textContent).toContain('$0.0007');
        expect(container.textContent).toContain('有缓存');
    });

    it('没有历史请求：仍画两根预估虚柱，不崩', async () => {
        const container = await renderChart([]);
        expect(container.querySelector('svg')).not.toBeNull();
        expect(container.querySelectorAll('rect.fill-chart-1').length).toBe(0);
        expect(container.textContent).toContain('还没有请求花费');
        expect(container.querySelectorAll('title').length).toBe(2);
    });
});
