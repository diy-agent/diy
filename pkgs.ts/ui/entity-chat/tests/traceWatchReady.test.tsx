// @vitest-environment happy-dom
// traceWatchReady.test.tsx —— 执行 / debug 两条观测视图在事件流重连（ready）后补拉快照。
//
// 回归（2026-12-30）：流重连（静默看门狗重开 / 断线重连）首帧是 ready，但 TraceLedger / TraceTree
// 只认 kind === 'trace'，断线期间结束的 span 与写库的请求账永远补不回来（要刷新页面）。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    listeners: [] as Array<(event: { kind: string }) => void>,
    fetched: [] as string[],
}));

vi.mock('../src/store', () => ({
    diy: {
        watch: (_chatId: string, listener: (event: { kind: string }) => void) => {
            mocks.listeners.push(listener);
            return () => undefined;
        },
    },
}));

const { TraceTree } = await import('../src/components/TraceTree');
const { TraceLedger } = await import('../src/components/TraceLedger');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    mocks.listeners.length = 0;
    mocks.fetched.length = 0;
    vi.stubGlobal(
        'fetch',
        vi.fn(async (input: unknown) => {
            const url = String(input);
            mocks.fetched.push(url);
            const body = url.includes('/api/traces/requests')
                ? { requests: [] }
                : { enabled: true, spans: [], stats: { capacity: 500 } };
            return { ok: true, json: async () => body } as never;
        }),
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
});

describe('观测视图：事件流 ready 后补拉快照', () => {
    it('TraceTree 收到 ready 重拉 /api/traces/recent', async () => {
        await act(async () => {
            root.render(<TraceTree chatId="chat-1" />);
        });
        await act(async () => {
            await flush();
        });
        const before = mocks.fetched.length;
        expect(before).toBeGreaterThan(0);

        await act(async () => {
            for (const listener of mocks.listeners) listener({ kind: 'ready' });
        });
        await act(async () => {
            await flush();
        });
        expect(mocks.fetched.length).toBeGreaterThan(before);
        expect(mocks.fetched.slice(before).some((url) => url.includes('/api/traces/recent'))).toBe(true);
    });

    it('TraceLedger 收到 ready 重拉 recent 与 requests', async () => {
        await act(async () => {
            root.render(<TraceLedger chatId="chat-1" />);
        });
        await act(async () => {
            await flush();
        });
        const beforeRecent = mocks.fetched.filter((url) => url.includes('/api/traces/recent')).length;
        const beforeRequests = mocks.fetched.filter((url) => url.includes('/api/traces/requests')).length;

        await act(async () => {
            for (const listener of mocks.listeners) listener({ kind: 'ready' });
        });
        await act(async () => {
            await flush();
        });
        const afterRecent = mocks.fetched.filter((url) => url.includes('/api/traces/recent')).length;
        const afterRequests = mocks.fetched.filter((url) => url.includes('/api/traces/requests')).length;
        expect(afterRecent).toBeGreaterThan(beforeRecent);
        expect(afterRequests).toBeGreaterThan(beforeRequests);
    });
});
