// @vitest-environment happy-dom
// page-bridge-act.test.tsx —— page.act 的 scroll 支路（回归：无 target 滚动不需要 DOM 索引）。
//
// 钉的判据：页面桥用 Sightline 观察（从不建 PageController 的 DOM 索引），
// 所以 `page.act { action: 'scroll' }` 不能走 `PageController.scroll`（它开头 assertIndexed() 必抛），
// 必须直接按屏滚动并回 ok:true。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { usePageBridge } from '@diy-agent/agent-ui';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** 每次滚动请求（scrollVertically 的像素量）；正 = 向下、负 = 向上 */
const scrollCalls: number[] = [];

vi.mock('@page-agent/page-controller', () => {
    /** 仿真实包的 PageController：没 updateTree() 建过索引时 scroll() 直接失败 */
    class PageController {
        private indexed = false;
        async updateTree(): Promise<string> {
            this.indexed = true;
            return '';
        }
        async scroll(options: { down?: boolean; numPages?: number }): Promise<{ success: boolean; message: string }> {
            if (!this.indexed) {
                return {
                    success: false,
                    message: '❌ Failed to scroll: Error: DOM tree not indexed yet. Can not perform actions on elements.',
                };
            }
            scrollCalls.push((options.numPages ?? 1) * (options.down === false ? -1 : 1));
            return { success: true, message: '✅ Scrolled page by 1 page.' };
        }
        dispose(): void {
            this.indexed = false;
        }
    }
    return {
        PageController,
        scrollVertically: async (amount: number): Promise<string> => {
            scrollCalls.push(amount);
            return `✅ Scrolled page by ${amount}px.`;
        },
        clickElement: async (): Promise<void> => undefined,
        inputTextElement: async (): Promise<void> => undefined,
        selectOptionElement: async (): Promise<void> => undefined,
    };
});

interface PendingPoll {
    resolve: (response: unknown) => void;
}

const polls: PendingPoll[] = [];
const replies: Array<Record<string, unknown>> = [];

function fakeResponse(body: unknown, status = 200): unknown {
    return { status, ok: status < 400, json: async () => body };
}

function installFetch(): void {
    const fetchMock = (input: unknown, init?: RequestInit): Promise<unknown> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input);
        if (url.includes('/poll')) {
            return new Promise((resolve) => {
                polls.push({ resolve });
                void init;
            });
        }
        if (url.includes('/reply')) {
            replies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
            return Promise.resolve(fakeResponse({ ok: true }));
        }
        return Promise.reject(new Error(`unexpected fetch ${url}`));
    };
    vi.stubGlobal('fetch', fetchMock);
}

let root: Root | undefined;
let container: HTMLDivElement | undefined;

async function flush(): Promise<void> {
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

function BridgeHost(): React.JSX.Element {
    usePageBridge({ endpoint: 'http://bridge.test/page', capabilities: [] });
    return <div />;
}

afterEach(() => {
    if (root !== undefined) act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    polls.length = 0;
    replies.length = 0;
    scrollCalls.length = 0;
    vi.unstubAllGlobals();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.body.innerHTML = '';
});

describe('page.act scroll：不依赖 DOM 索引', () => {
    it('没有 target 的 scroll 直接按屏滚动并回 ok:true', async () => {
        installFetch();
        container = document.createElement('div');
        document.body.append(container);
        root = createRoot(container);
        act(() => {
            root?.render(<BridgeHost />);
        });
        await flush();
        expect(polls.length).toBe(1);

        act(() => {
            polls[0]?.resolve(
                fakeResponse({ requestId: 'r1', method: 'page.act', params: { action: 'scroll', down: true, pages: 1 } }),
            );
        });
        await flush();

        const reply = replies.find((body) => body['requestId'] === 'r1');
        const result = reply?.['result'] as { ok?: boolean; error?: string } | undefined;
        expect(result?.ok, JSON.stringify(reply)).toBe(true);
        expect(scrollCalls.length).toBe(1);
        expect(scrollCalls[0]).toBeGreaterThan(0);
    });
});
