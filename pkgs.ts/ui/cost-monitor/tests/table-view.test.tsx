// @vitest-environment happy-dom
// table-view.test.tsx —— #272 图-first 重构：表格视图的分页 / 折叠。
//
// 钉两件事：
//   1. 逐请求明细分页（50 行/页）—— 不会把几百行一次铺上屏；
//   2. 版本维度 / 压缩记录 / 冷却时间折叠区默认收起（触发按钮 aria-expanded=false），点开才展开。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CostMonitorPanel } from '../src/CostMonitorPanel';
import type { CostAnalysisData, CostRequest } from '../src/types';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const req = (i: number): CostRequest => ({
    id: i,
    chatId: 'c1',
    botId: 'b1',
    turn: i,
    turnId: `t${String(i)}`,
    step: 0,
    kind: 'main',
    modelKey: 'a@prov/m-chat',
    account: 'a',
    provider: 'prov',
    model: 'prov/m-chat',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 900,
    cacheWriteTokens: 0,
    cost: 0.001 * i,
    durationMs: 1000,
    status: 'ok',
    finishReason: 'stop',
    at: 1_700_000_000_000 + i * 1000,
    startedAt: 1_700_000_000_000 + i * 1000 - 1000,
    hitRatio: 0.9,
    attr: 'hit',
    cmpState: 'hit',
    diffText: '',
    gapMin: null,
    sameTurn: false,
    appended: null,
    prevLen: null,
    hitCost: 0.0001,
    wasted: 0,
});

const DATA: CostAnalysisData = {
    generatedAt: 0,
    scope: 'chat',
    chatId: 'c1',
    chats: [{ id: 'c1', name: '会话甲' }],
    requests: Array.from({ length: 51 }, (_, i) => req(i + 1)),
    byVersion: [
        {
            version: 'v1',
            requests: 51,
            cost: 1.351,
            wasted: 0,
            attrs: { hit: 51, 'known-reset': 0, self: 0, provider: 0, unknown: 0 },
            firstAt: 1_700_000_000_000,
            lastAt: 1_700_000_051_000,
        },
    ],
    byContext: [],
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

const fetchImpl = (() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve(DATA) })) as unknown as typeof fetch;

describe('#272 表格视图：分页 + 折叠', () => {
    it('逐请求明细分页 50 行/页；下一页能看到第 51 条', async () => {
        act(() => {
            root.render(<CostMonitorPanel chatId="c1" scope="chat" fetchImpl={fetchImpl} />);
        });
        await flush();
        const tableTab = [...container.querySelectorAll('button')].find((b) => b.textContent === '表格');
        act(() => {
            tableTab?.click();
        });
        await flush();

        expect(container.textContent).toContain('第 1 / 2 页');
        expect(container.textContent).toContain('共 51 条');
        // 第一页只渲染 50 行（表格 tbody 的 tr 数；排序默认花费降序，第 51 条在第二页）
        const detailSection = [...container.querySelectorAll('section')].find((s) =>
            s.textContent?.includes('逐请求明细'),
        );
        expect(detailSection).toBeDefined();
        expect(detailSection?.querySelectorAll('tbody tr').length).toBe(50);

        const next = [...container.querySelectorAll('button')].find((b) => b.textContent === '下一页');
        expect(next).toBeDefined();
        act(() => {
            next?.click();
        });
        await flush();
        expect(container.textContent).toContain('第 2 / 2 页');
        const detailAfter = [...container.querySelectorAll('section')].find((s) =>
            s.textContent?.includes('逐请求明细'),
        );
        expect(detailAfter?.querySelectorAll('tbody tr').length).toBe(1);
    });

    it('版本维度 / 压缩记录 / 冷却时间折叠区默认收起，点开才展开', async () => {
        act(() => {
            root.render(<CostMonitorPanel chatId="c1" scope="chat" fetchImpl={fetchImpl} />);
        });
        await flush();
        const tableTab = [...container.querySelectorAll('button')].find((b) => b.textContent === '表格');
        act(() => {
            tableTab?.click();
        });
        await flush();

        for (const testId of ['cost-by-version', 'cost-compactions', 'cost-by-gap']) {
            const section = container.querySelector(`[data-testid="${testId}"]`);
            expect(section).not.toBeNull();
            const trigger = section!.querySelector('button');
            expect(trigger?.getAttribute('aria-expanded')).toBe('false');
        }
        // 点开「版本维度」→ 展开（aria-expanded=true），表行出现
        const versionTrigger = container.querySelector('[data-testid="cost-by-version"] button');
        act(() => {
            (versionTrigger as HTMLButtonElement | null)?.click();
        });
        await flush();
        expect(container.querySelector('[data-testid="cost-by-version"] button')?.getAttribute('aria-expanded')).toBe(
            'true',
        );
        expect(container.querySelector('[data-testid="cost-version-v1"]')).not.toBeNull();
    });
});
