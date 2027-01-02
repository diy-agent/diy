// @vitest-environment happy-dom
// waste-trend.test.tsx —— #272 u8：费用页「未命中口径拆分 + 比例指标」与「趋势 · 按日 / 按小时」。
// 钉：五桶行 / 比例卡片渲染、过期桶拿到服务器缓存过期的多付、时间序列切换日/时不报错且柱子在。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CostMonitorPanel } from '../src/CostMonitorPanel';
import { makeCostServer } from './cost-test-server';
import type { CostAnalysisData, CostRequest } from '../src/types';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const req = (over: Partial<CostRequest>): CostRequest => ({
    id: 1,
    chatId: 'c1',
    turn: 1,
    turnId: 't1',
    step: 0,
    kind: 'main',
    modelKey: 'a@prov/m1',
    account: 'a',
    provider: 'prov',
    model: 'prov/m1',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 900,
    cacheWriteTokens: 0,
    cost: 0.1,
    durationMs: 1000,
    status: 'ok',
    finishReason: 'stop',
    at: 1000,
    hitRatio: 0.9,
    attr: 'hit',
    cmpState: 'hit',
    diffText: '',
    gapMin: 1,
    sameTurn: false,
    appended: null,
    prevLen: null,
    hitCost: 0.01,
    wasted: 0,
    ...over,
});

const DATA: CostAnalysisData = {
    generatedAt: 0,
    scope: 'all',
    chatId: null,
    chats: [{ id: 'c1', name: '会话甲' }],
    requests: [
        // 正常未命中（同轮内每步增量）
        req({ id: 1, at: 1000, sameTurn: true, hitRatio: 0.9, cost: 0.1, wasted: 0.01 }),
        // 服务器缓存过期（跨轮 30 分钟，非命中）
        req({ id: 2, at: 2_000_000, gapMin: 30, hitRatio: 0.1, cacheReadTokens: 100, attr: 'provider', cost: 0.6, wasted: 0.5 }),
        // 压缩换段
        req({ id: 3, at: 2_000_100, gapMin: 1, hitRatio: 0.2, cacheReadTokens: 200, attr: 'known-reset', knownResetKind: 'compact', cost: 0.2, wasted: 0.15 }),
        // 我们破坏缓存（bug）
        req({ id: 4, at: 2_000_200, gapMin: 1, hitRatio: 0.2, cacheReadTokens: 200, attr: 'self', cost: 0.4, wasted: 0.34 }),
    ],
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    try {
        act(() => root.unmount());
    } catch {
        /* 用例里已卸载过 */
    }
    container.remove();
});

async function flush(): Promise<void> {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

describe('未命中口径拆分 + 时间序列（#272 u8）', () => {
    it('五桶行 / 比例卡片渲染；切换按日 / 按小时不报错', async () => {
        const errors: unknown[] = [];
        const origError = console.error;
        console.error = (...args: unknown[]): void => {
            errors.push(args);
        };
        try {
            const fetchImpl = makeCostServer(DATA);
            act(() => {
                root.render(<CostMonitorPanel chatId="c1" fetchImpl={fetchImpl} initialScope="chat" />);
            });
            await flush();
            await flush();

            expect(container.textContent).toContain('未命中口径拆分');
            for (const bucket of ['fresh', 'expired', 'compact', 'other-reset', 'self']) {
                expect(container.querySelector(`[data-testid="waste-bucket-${bucket}"]`)).not.toBeNull();
            }
            // 比例指标卡片
            expect(container.querySelector('[data-testid="ratio-expired"]')).not.toBeNull();
            expect(container.querySelector('[data-testid="ratio-compact"]')).not.toBeNull();
            expect(container.textContent).toContain('缓存命中率');
            expect(container.textContent).toContain('未命中占比');

            // 过期桶行里有服务商过期多付金额
            const expiredRow = container.querySelector('[data-testid="waste-bucket-expired"]');
            expect(expiredRow?.textContent ?? '').toContain('$0.5000');

            // 趋势：默认按日；切到按小时仍渲染柱子（数据跨天）
            expect(container.querySelector('[data-chart="cost-trend"]')).not.toBeNull();
            expect(container.querySelector('[data-testid="cost-trend-bars"]')).not.toBeNull();
            const hourTab = container.querySelector('[data-testid="cost-trend-hour"]');
            expect(hourTab).not.toBeNull();
            await act(async () => {
                (hourTab as HTMLElement).click();
            });
            await flush();
            expect(container.querySelector('[data-testid="cost-trend-bars"]')).not.toBeNull();
            expect(container.querySelector('[data-chart="cost-trend"]')).not.toBeNull();
        } finally {
            console.error = origError;
        }
        expect(errors).toEqual([]);
    });
});
