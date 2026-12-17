// @vitest-environment happy-dom
// costForecastChart.test.tsx —— 上下文面板的预估柱状图：历史每请求一根柱 + 压缩预估虚柱。
//
// 2026-12-17 用户：柱状图，每个请求一根柱、标注金额坐标、hover 显示实际花费明细，
// 末尾用虚柱画当前压缩选项的预估（「不压缩那个柱去掉，只要压缩预测」）。
// 锁：历史柱数 = 请求数、纵轴有 $ 刻度、hover 出明细、只有一根虚柱、没有请求时也能渲染。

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

async function renderChart(points: ReturnType<typeof requestCostPoints>): Promise<HTMLElement> {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    await act(async () => {
        root.render(
            <CostForecastChart
                requests={points}
                compress={{ tokens: 50_000, cached: 0.0003, uncached: 0.016 }}
                compressLabel="摘要压缩"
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

    it('柱状图：每请求一根历史柱、纵轴 $ 刻度、只保留压缩预估一根虚柱', async () => {
        const container = await renderChart(requestCostPoints(rows));
        expect(container.querySelector('svg')).not.toBeNull();
        // 每请求一根柱（3 个有金额的请求 → 3 根 fill-chart-1 柱）
        expect(container.querySelectorAll('rect.fill-chart-1').length).toBe(3);
        // 纵轴金额刻度（含 $0 与最大值 $0.1）
        const text = container.textContent ?? '';
        expect(text).toContain('$0');
        expect(text).toContain('$0.100');
        // 虚柱只有压缩预估这一根；「不压缩」不再画
        expect(text).toContain('摘要压缩');
        expect(text).not.toContain('不压缩');
        const titles = Array.from(container.querySelectorAll('title')).map((node) => node.textContent ?? '');
        expect(titles.some((title) => title.startsWith('摘要压缩 ≈'))).toBe(true);
        expect(titles.some((title) => title.startsWith('不压缩 ≈'))).toBe(false);
        // 概览行
        expect(text).toContain('最近 3 个请求');
    });

    it('hover 历史柱：显示实际花费明细（输入/缓存/输出/金额）', async () => {
        const container = await renderChart(requestCostPoints(rows));
        const firstBar = container.querySelector('rect.fill-chart-1');
        expect(firstBar).not.toBeNull();
        await act(async () => {
            firstBar!.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        });
        const text = container.textContent ?? '';
        expect(text).toContain('#1.1');
        expect(text).toContain('输入 8.0k');
        expect(text).toContain('输出 500');
        expect(text).toContain('$0.100');
    });

    it('没有历史请求：仍画压缩预估虚柱，不崩', async () => {
        const container = await renderChart([]);
        expect(container.querySelector('svg')).not.toBeNull();
        expect(container.querySelectorAll('rect.fill-chart-1').length).toBe(0);
        expect(container.textContent).toContain('还没有历史请求花费');
        expect(container.querySelectorAll('title').length).toBe(1);
    });
});
