// @vitest-environment happy-dom
// page-bridge.test.tsx —— 页面桥（usePageBridge）命令处理：semantic.snapshot 回页面语义树快照。
//
// 页面桥只做「只读语义树」这一条新命令：poll 自报 semantic 能力，收到 semantic.snapshot 时调
// semanticSnapshot() 取当前快照，原样回给服务端（执行仍走 page.act，不在这里提供写接口）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { usePageBridge } from '../src/page-bridge';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const TREE = { kind: 'page', id: 'settings', title: '设置', children: [{ kind: 'region', id: 'flow-templates' }] };

function BridgeHost({ snapshot }: { snapshot?: () => unknown }) {
    usePageBridge({
        endpoint: '/api/page',
        pollTimeoutMs: 50,
        ...(snapshot === undefined ? {} : { semanticSnapshot: snapshot }),
    });
    return null;
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
    const started = Date.now();
    while (!check()) {
        if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
        await new Promise((resolve) => setTimeout(resolve, 5));
    }
}

describe('usePageBridge：semantic.snapshot', () => {
    let container: HTMLDivElement;
    let root: Root;
    let fetchMock: ReturnType<typeof vi.fn>;
    const originalFetch = globalThis.fetch;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(() => {
        act(() => root.unmount());
        container.remove();
        globalThis.fetch = originalFetch;
    });

    it('poll 自报 semantic 能力 → 收到 semantic.snapshot 回 semanticSnapshot() 的快照', async () => {
        let polls = 0;
        const pollUrls: string[] = [];
        const replies: Record<string, unknown>[] = [];
        fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.includes('/poll')) {
                pollUrls.push(url);
                polls += 1;
                if (polls === 1) {
                    return Promise.resolve(
                        new Response(JSON.stringify({ requestId: 'req-1', method: 'semantic.snapshot', params: {} }), {
                            status: 200,
                        }),
                    );
                }
                // 第二轮之后挂起直到卸载 abort（不要真的空转）
                return new Promise<Response>((_, reject) => {
                    init?.signal?.addEventListener('abort', () => {
                        reject(new DOMException('aborted', 'AbortError'));
                    });
                });
            }
            if (url.endsWith('/reply')) {
                replies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
                return Promise.resolve(new Response('{}', { status: 200 }));
            }
            return Promise.reject(new Error(`unexpected fetch ${url}`));
        });
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        await act(async () => {
            root.render(<BridgeHost snapshot={() => TREE} />);
        });
        await act(async () => {
            await waitFor(() => replies.length === 1);
        });

        expect(pollUrls[0]).toContain('caps=snapshot,guide,act,cap,semantic');
        expect(replies[0]).toEqual({ requestId: 'req-1', result: TREE });
    });

    it('没给 semanticSnapshot → 回 null（不抛错）', async () => {
        let polls = 0;
        const replies: Record<string, unknown>[] = [];
        fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.includes('/poll')) {
                polls += 1;
                if (polls === 1) {
                    return Promise.resolve(
                        new Response(JSON.stringify({ requestId: 'req-2', method: 'semantic.snapshot', params: {} }), {
                            status: 200,
                        }),
                    );
                }
                return new Promise<Response>((_, reject) => {
                    init?.signal?.addEventListener('abort', () => {
                        reject(new DOMException('aborted', 'AbortError'));
                    });
                });
            }
            if (url.endsWith('/reply')) {
                replies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
                return Promise.resolve(new Response('{}', { status: 200 }));
            }
            return Promise.reject(new Error(`unexpected fetch ${url}`));
        });
        globalThis.fetch = fetchMock as unknown as typeof fetch;

        await act(async () => {
            root.render(<BridgeHost />);
        });
        await act(async () => {
            await waitFor(() => replies.length === 1);
        });

        expect(replies[0]).toEqual({ requestId: 'req-2', result: null });
    });
});
