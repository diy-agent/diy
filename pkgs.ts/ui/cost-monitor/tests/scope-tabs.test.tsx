// @vitest-environment happy-dom
// scope-tabs.test.tsx —— u68：金额面板三档 tab（当前会话 / 全部会话 / 全局助手）。
//   · 当前会话 → /api/cost/analysis?scope=chat&chat=<chatId>
//   · 全部会话 → scope=all（不过滤）
//   · 全局助手 → 也拉 scope=all，但本地只留 chatId === page-assistant 的行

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

const req = (over: Partial<CostRequest>): CostRequest => ({
    id: 1,
    chatId: 'c1',
    turn: 1,
    turnId: 't1',
    step: 0,
    kind: 'main',
    modelKey: 'a@prov/m-chat',
    account: 'a',
    provider: 'prov',
    model: 'prov/m-chat',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.1,
    durationMs: 1000,
    status: 'ok',
    finishReason: 'stop',
    at: 1000,
    hitRatio: 0,
    attr: 'self',
    cmpState: 'changed',
    diffText: '',
    gapMin: null,
    sameTurn: false,
    appended: null,
    prevLen: null,
    hitCost: 0.01,
    wasted: 0.09,
    ...over,
});

const DATA: CostAnalysisData = {
    generatedAt: 0,
    scope: 'all',
    chatId: null,
    chats: [
        { id: 'c1', name: '会话甲' },
        { id: 'page-assistant', name: '助手会话乙' },
    ],
    requests: [
        req({ id: 1, chatId: 'c1' }),
        req({ id: 2, chatId: 'page-assistant', modelKey: 'a@prov/m-global', model: 'prov/m-global' }),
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

function render(fetchImpl: typeof fetch): void {
    act(() => {
        root.render(<CostMonitorPanel chatId="c1" fetchImpl={fetchImpl} />);
    });
}

/** 模拟服务端：scope=chat 只回本会话，scope=all 回全部 */
const serverFetch = (urls?: string[]): typeof fetch =>
    ((url: string) => {
        urls?.push(url);
        const isChat = url.includes('scope=chat');
        const body: CostAnalysisData = isChat
            ? { ...DATA, scope: 'chat', chatId: 'c1', requests: DATA.requests.filter((r) => r.chatId === 'c1') }
            : DATA;
        return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
    }) as unknown as typeof fetch;

describe('u68 花费面板多 tab', () => {
    it('三个 tab 都在，当前会话默认选中', async () => {
        render(serverFetch());
        await flush();
        expect(container.textContent).toContain('当前会话');
        expect(container.textContent).toContain('全部会话');
        expect(container.textContent).toContain('全局助手');
        expect(container.textContent).toContain('会话甲');
        expect(container.textContent).not.toContain('助手会话乙');
    });

    it('切到「全局助手」只留 page-assistant 的行', async () => {
        const urls: string[] = [];
        render(serverFetch(urls));
        await flush();
        expect(urls[0]).toBe('/api/cost/analysis?scope=chat&chat=c1');

        const globalTab = [...container.querySelectorAll('button')].find((b) => b.textContent === '全局助手');
        expect(globalTab).toBeDefined();
        await act(async () => {
            globalTab?.click();
        });
        await flush();
        expect(urls).toContain('/api/cost/analysis?scope=all');
        expect(container.textContent).toContain('助手会话乙');
        expect(container.textContent).not.toContain('会话甲');
    });
});
