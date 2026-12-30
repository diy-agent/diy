// @vitest-environment happy-dom
// version-filter.test.tsx —— 2026-12-31 用户两条口径：
//   1. 版本选择 = 全局筛选（与供应商/模型同一行），展开为版本表格，默认当前版本，另有「全部」（重，需二次确认）；
//   2. 逐请求明细：点行就在该行下方展开详情（不再放到页底）。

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

const req = (i: number, version: string): CostRequest => ({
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
    appVersion: version,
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
    currentVersion: 'v2',
    requests: [req(1, 'v1'), req(2, 'v1'), req(3, 'v2'), req(4, 'v2')],
    byVersion: [
        {
            version: 'v2',
            requests: 2,
            cost: 0.007,
            wasted: 0,
            attrs: { hit: 2, 'known-reset': 0, self: 0, provider: 0, unknown: 0 },
            firstAt: 1_700_000_003_000,
            lastAt: 1_700_000_004_000,
        },
        {
            version: 'v1',
            requests: 2,
            cost: 0.003,
            wasted: 0,
            attrs: { hit: 2, 'known-reset': 0, self: 0, provider: 0, unknown: 0 },
            firstAt: 1_700_000_001_000,
            lastAt: 1_700_000_002_000,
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
    document.body.innerHTML = '';
});

async function flush(): Promise<void> {
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
}

const fetchImpl = (() =>
    Promise.resolve({ ok: true, json: () => Promise.resolve(DATA) })) as unknown as typeof fetch;

async function renderPanel(): Promise<void> {
    act(() => {
        root.render(<CostMonitorPanel chatId="c1" scope="chat" fetchImpl={fetchImpl} />);
    });
    await flush();
}

function click(el: Element | null | undefined): void {
    act(() => {
        (el as HTMLElement | null)?.click();
    });
}

describe('版本全局筛选（默认当前版本 · 展开表格 · 全部需确认）', () => {
    it('默认选中当前版本：触发按钮显示当前版本，明细只剩当前版本的请求', async () => {
        await renderPanel();
        const trigger = container.querySelector('[data-testid="cost-version-filter"]');
        expect(trigger?.textContent).toContain('当前版本 v2');

        // 切到表格视图 → 逐请求明细只有 v2 的两条
        const tableTab = [...container.querySelectorAll('button')].find((b) => b.textContent === '表格');
        click(tableTab);
        await flush();
        const detailSection = [...container.querySelectorAll('section')].find((s) =>
            s.textContent?.includes('逐请求明细'),
        );
        expect(detailSection?.textContent).toContain('2 条');
        expect(detailSection?.querySelectorAll('tbody tr').length).toBe(2);
    });

    it('点开是版本表格；点行切到该版本', async () => {
        await renderPanel();
        click(container.querySelector('[data-testid="cost-version-filter"]'));
        await flush();
        const v1 = document.body.querySelector('[data-testid="cost-version-option-v1"]');
        expect(v1).not.toBeNull();
        click(v1);
        await flush();
        expect(container.querySelector('[data-testid="cost-version-filter"]')?.textContent).toContain('版本：v1');

        // v1 只有 2 条？不——v1 是 2 条 / v2 是 2 条，所以看触发文字就够；再点「当前」不用管
    });

    it('选「全部」要二次确认（计算量大），确认前不改筛选', async () => {
        await renderPanel();
        click(container.querySelector('[data-testid="cost-version-filter"]'));
        await flush();
        click(document.body.querySelector('[data-testid="cost-version-option-all"]'));
        await flush();
        // 确认条出现，但还没生效
        expect(document.body.querySelector('[data-testid="cost-version-all-confirm"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="cost-version-filter"]')?.textContent).toContain('当前版本 v2');

        const confirmBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent === '确定看全部');
        click(confirmBtn);
        await flush();
        expect(container.querySelector('[data-testid="cost-version-filter"]')?.textContent).toContain('全部版本');
    });
});

describe('当前版本无请求（lab 快照）时的默认与可点性', () => {
    const DATA2: CostAnalysisData = {
        ...DATA,
        currentVersion: 'v9',
        byVersion: [
            {
                version: 'v9',
                requests: 0,
                cost: 0,
                wasted: 0,
                attrs: { hit: 0, 'known-reset': 0, self: 0, provider: 0, unknown: 0 },
                firstAt: null,
                lastAt: null,
            },
            ...(DATA.byVersion ?? []),
        ],
    };
    const fetch2 = (() =>
        Promise.resolve({ ok: true, json: () => Promise.resolve(DATA2) })) as unknown as typeof fetch;

    it('当前版本无请求 → 默认回落全部版本（不空页）；当前行可点，点了能选中（即使 0 请求）', async () => {
        act(() => {
            root.render(<CostMonitorPanel chatId="c1" scope="chat" fetchImpl={fetch2} />);
        });
        await flush();
        const trigger = container.querySelector('[data-testid="cost-version-filter"]');
        // 默认不能是空页：当前版本无数据 → 全部版本
        expect(trigger?.textContent).toContain('全部版本（当前版本无请求）');
        const tableTab = [...container.querySelectorAll('button')].find((b) => b.textContent === '表格');
        click(tableTab);
        await flush();
        const detailSection = [...container.querySelectorAll('section')].find((s) =>
            s.textContent?.includes('逐请求明细'),
        );
        expect(detailSection?.textContent).toContain('4 条');

        // 打开表格：当前行带「当前 · 无请求」徒标、没有选中底色，且点得动
        click(trigger);
        await flush();
        const cur = document.body.querySelector('[data-testid="cost-version-option-v9"]');
        expect(cur).not.toBeNull();
        expect(cur?.textContent).toContain('当前 · 无请求');
        expect(cur?.className.split(' ')).not.toContain('bg-accent');
        click(cur);
        await flush();
        // 点了就能选中（显式选到该版本，哪怕它 0 请求）
        expect(container.querySelector('[data-testid="cost-version-filter"]')?.textContent).toContain('版本：v9');
    });
});

describe('逐请求明细：点行在行下展开详情', () => {
    it('详情行紧跟被点的那一行（同一个 tbody 内），页底不再有独立详情区', async () => {
        await renderPanel();
        const tableTab = [...container.querySelectorAll('button')].find((b) => b.textContent === '表格');
        click(tableTab);
        await flush();

        const detailSection = [...container.querySelectorAll('section')].find((s) =>
            s.textContent?.includes('逐请求明细'),
        );
        expect(detailSection).toBeDefined();
        // 页底独立「请求数据行」区没了
        expect(container.textContent).not.toContain('请求数据行');

        const tbody = detailSection!.querySelector('tbody')!;
        const firstRow = tbody.querySelector('tr')!;
        click(firstRow);
        await flush();

        const detailRow = tbody.querySelector('[data-testid^="request-detail-row-"]');
        expect(detailRow).not.toBeNull();
        // 紧跟点中的那一行（同一个 tbody 的相邻 tr）
        expect(firstRow.nextElementSibling).toBe(detailRow);
        expect(detailRow?.querySelector('[data-testid="request-detail"]')).not.toBeNull();
        // 再点一下收起
        click(firstRow);
        await flush();
        expect(tbody.querySelector('[data-testid^="request-detail-row-"]')).toBeNull();
    });
});
