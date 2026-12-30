// @vitest-environment happy-dom
// tab-filters.test.tsx —— 2026-12-31 用户：
//   ① 当前会话/全部会话/全局助手 与供应商/模型/版本同级（默认当前会话）；
//   ② 时段圈选、供应商/模型/版本 等筛选条件也要对「压缩效果」「回测」tab 生效。
//   · 压缩效果：压缩记录按压缩时刻（时段）+ 紧接压缩后第一条请求（供应商/模型/版本）过滤；
//   · 回测：请求 /api/cost/backtest，带 scope/chat/version/provider/model/from/to。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CostMonitorPanel } from '../src/CostMonitorPanel';
import type { CompactionBacktest, CostAnalysisData, CostContextCompaction, CostRequest } from '../src/types';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const req = (i: number, at: number, version: string, provider = 'p1', modelKey = 'a@p1/m1'): CostRequest => ({
    id: i,
    chatId: 'c1',
    botId: 'b1',
    turn: i,
    turnId: `t${String(i)}`,
    step: 0,
    kind: 'main',
    modelKey,
    account: 'a',
    provider,
    model: modelKey.replace(/^[^/]*\//, ''),
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 900,
    cacheWriteTokens: 0,
    cost: 0.01,
    durationMs: 100,
    status: 'ok',
    finishReason: 'stop',
    at,
    startedAt: at - 100,
    appVersion: version,
    hitRatio: 0.9,
    attr: 'hit',
    cmpState: 'hit',
    diffText: '',
    gapMin: null,
    sameTurn: false,
    appended: null,
    prevLen: null,
    hitCost: 0.001,
    wasted: 0,
});

const comp = (contextId: string, at: number): CostContextCompaction => ({
    contextId,
    at,
    turn: 1,
    turnId: 't1',
    origin: 'manual',
    reason: 'manual',
    source: 'turn-engine',
    dropped: 10,
    before: { entries: 10, chars: 1000 },
    after: { entries: 1, chars: 100 },
    durationMs: 50,
    summarized: false,
    summaryChars: null,
    summaryError: null,
    summaryUsage: null,
});

const DATA: CostAnalysisData = {
    generatedAt: 0,
    scope: 'chat',
    chatId: 'c1',
    chats: [{ id: 'c1', name: '会话甲' }],
    currentVersion: 'v2',
    requests: [req(1, 1000, 'v1'), req(2, 3000, 'v1'), req(3, 6000, 'v2')],
    byContext: [
        {
            chatId: 'c1',
            botId: 'b1',
            contextId: 'ctx1',
            fromAt: null,
            toAt: 2000,
            requests: 1,
            unpricedRequests: 0,
            cost: 0.01,
            inputTokens: 1000,
            outputTokens: 100,
            cacheReadTokens: 900,
            cacheWriteTokens: 0,
            hitRatio: 0.9,
            compaction: comp('ctx1', 2000),
        },
        {
            chatId: 'c1',
            botId: 'b1',
            contextId: 'ctx2',
            fromAt: 2000,
            toAt: 5000,
            requests: 1,
            unpricedRequests: 0,
            cost: 0.01,
            inputTokens: 1000,
            outputTokens: 100,
            cacheReadTokens: 900,
            cacheWriteTokens: 0,
            hitRatio: 0.9,
            compaction: comp('ctx2', 5000),
        },
        {
            chatId: 'c1',
            botId: 'b1',
            contextId: 'ctx3',
            fromAt: 5000,
            toAt: null,
            requests: 1,
            unpricedRequests: 0,
            cost: 0.01,
            inputTokens: 1000,
            outputTokens: 100,
            cacheReadTokens: 900,
            cacheWriteTokens: 0,
            hitRatio: 0.9,
            compaction: null,
        },
    ],
    byVersion: [
        {
            version: 'v2',
            requests: 1,
            cost: 0.01,
            wasted: 0,
            attrs: { hit: 1, 'known-reset': 0, self: 0, provider: 0, unknown: 0 },
            firstAt: 6000,
            lastAt: 6000,
        },
        {
            version: 'v1',
            requests: 2,
            cost: 0.02,
            wasted: 0,
            attrs: { hit: 2, 'known-reset': 0, self: 0, provider: 0, unknown: 0 },
            firstAt: 1000,
            lastAt: 3000,
        },
    ],
};

const BT: CompactionBacktest = {
    generatedAt: 0,
    actualCost: 1,
    requests: 3,
    actualCompactions: 1,
    postCompactTokens: 1000,
    compactionAvgCost: 0.5,
    recallAvgTokens: 2000,
    recallAvgDurationMs: 1000,
    recallAvgSteps: 2,
    policies: [],
    note: 'n',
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

function click(el: Element | null | undefined): void {
    act(() => {
        (el as HTMLElement | null)?.click();
    });
}

describe('压缩效果 / 回测 tab 跟随筛选条件', () => {
    it('版本=当前（v2）：压缩记录只剩锚请求是 v2 的那次；回测请求带 version=v2', async () => {
        const urls: string[] = [];
        const fetchImpl = ((url: string) => {
            urls.push(url);
            const body = url.startsWith('/api/cost/backtest')
                ? { backtest: BT }
                : (() => {
                      if (url.includes('scope=chat')) return DATA;
                      return DATA;
                  })();
            return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
        }) as unknown as typeof fetch;

        act(() => {
            root.render(<CostMonitorPanel chatId="c1" scope="chat" fetchImpl={fetchImpl} />);
        });
        await flush();

        // 切到「压缩效果」tab
        const statsTab = [...container.querySelectorAll('button')].find((b) => b.textContent === '压缩效果');
        click(statsTab);
        await flush();

        // ctx2 的锚请求是 req3(v2)，ctx1 的锚是 req2(v1) → 只剩 ctx2
        expect(container.querySelector('[data-testid="cost-compaction-ctx2"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="cost-compaction-ctx1"]')).toBeNull();

        // 回测也按当前筛选向后端要
        expect(urls.some((u) => u === '/api/cost/backtest?scope=chat&chat=c1&version=v2')).toBe(true);

        // 改成「全部版本」→ 两次压缩都回来；回测请求不带 version
        click(container.querySelector('[data-testid="cost-version-filter"]'));
        await flush();
        click(document.body.querySelector('[data-testid="cost-version-option-all"]'));
        await flush();
        const confirmBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent === '确定看全部');
        click(confirmBtn);
        await flush();
        expect(container.querySelector('[data-testid="cost-compaction-ctx1"]')).not.toBeNull();
        expect(container.querySelector('[data-testid="cost-compaction-ctx2"]')).not.toBeNull();
        expect(urls.some((u) => u === '/api/cost/backtest?scope=chat&chat=c1')).toBe(true);
    });

    it('会话档位（当前会话/全部会话/全局助手）在筛选行里，默认当前会话', async () => {
        const urls: string[] = [];
        const fetchImpl = ((url: string) => {
            urls.push(url);
            const body = url.startsWith('/api/cost/backtest') ? { backtest: BT } : DATA;
            return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
        }) as unknown as typeof fetch;
        act(() => {
            root.render(<CostMonitorPanel chatId="c1" fetchImpl={fetchImpl} />);
        });
        await flush();
        // 默认当前会话：第一次拉的 scope=chat
        expect(urls[0]).toBe('/api/cost/analysis?scope=chat&chat=c1');
        // 三档都在（筛选行），点全部会话 → scope=all
        const allTab = [...container.querySelectorAll('button')].find((b) => b.textContent === '全部会话');
        click(allTab);
        await flush();
        expect(urls.some((u) => u === '/api/cost/analysis?scope=all')).toBe(true);
    });
});
