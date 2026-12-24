// @vitest-environment happy-dom
// page-bridge-hook.test.tsx —— usePageBridge 的轮询行为（批 8：可见性即时重报 / 长命令不阻塞轮询）。
//
// 钉的两条判据：
//   ① visibilitychange 触发时，当前 poll 立刻被 abort 并按新的 visible=focused 状态重发
//      （不再让旧的 visible=0 poll 挂 10s 挡住命令）；
//   ② 领到一条长命令（cap.call 等用户确认）后，轮询立刻继续，下一条命令照常被领走并回包。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { defineTool, usePageBridge } from '@diy-agent/agent-ui';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface PendingPoll {
    url: string;
    signal?: AbortSignal;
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
            return new Promise((resolve, reject) => {
                const signal = init?.signal ?? undefined;
                const entry: PendingPoll = { url, ...(signal === undefined ? {} : { signal }), resolve };
                polls.push(entry);
                signal?.addEventListener('abort', () => {
                    reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
                });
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

function mount(node: React.ReactNode): void {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    act(() => {
        root?.render(<>{node}</>);
    });
}

afterEach(() => {
    if (root !== undefined) act(() => root?.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    polls.length = 0;
    replies.length = 0;
    vi.unstubAllGlobals();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    document.body.innerHTML = '';
});

function BridgeHost(props: { requestConfirm?: (request: { name: string; prompt: string }) => boolean | Promise<boolean> }): React.JSX.Element {
    usePageBridge({
        endpoint: 'http://bridge.test/page',
        ...(props.requestConfirm === undefined ? {} : { requestConfirm: props.requestConfirm }),
        capabilities: [
            defineTool({
                name: 'demo.confirm',
                description: '需确认的动作',
                execute: () => ({ done: true }),
            }),
        ],
    });
    return <div />;
}

describe('usePageBridge：可见性变化立刻重报（批 8 / u27）', () => {
    it('visibilitychange → 当前 poll 被 abort，立刻按新的 visible 值重发', async () => {
        installFetch();
        let visibility: DocumentVisibilityState = 'hidden';
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });

        mount(<BridgeHost />);
        await flush();
        expect(polls.length).toBe(1);
        expect(polls[0]?.url).toContain('visible=0');
        expect(polls[0]?.url).toContain('tabId=');
        expect(polls[0]?.url).toContain('focused=');
        expect(polls[0]?.url).toContain('activeAgoMs=');

        // 切回前台：旧 poll 立即 abort（不挂到超时），并立刻用 visible=1 重发
        visibility = 'visible';
        document.dispatchEvent(new Event('visibilitychange'));
        await flush();
        expect(polls[0]?.signal?.aborted).toBe(true);
        expect(polls.length).toBe(2);
        expect(polls[1]?.url).toContain('visible=1');
    });
});

describe('usePageBridge：最近用户交互 activeAgoMs（生产 review u34）', () => {
    it('用户动过后重发的 poll 带很小的 activeAgoMs（服务端多 tab 都 focused 时据此选活跃页）', async () => {
        installFetch();
        mount(<BridgeHost />);
        await flush();
        document.dispatchEvent(new Event('pointerdown'));
        document.dispatchEvent(new Event('visibilitychange')); // kick → 立刻重发
        await flush();
        const last = polls[polls.length - 1];
        expect(last).toBeDefined();
        const url = new URL(last?.url ?? '', 'http://x');
        const ago = Number(url.searchParams.get('activeAgoMs'));
        expect(Number.isFinite(ago)).toBe(true);
        expect(ago).toBeGreaterThanOrEqual(0);
        expect(ago).toBeLessThan(1000);
    });
});

describe('usePageBridge：长命令不阻塞轮询（批 8 / u28）', () => {
    it('领到等确认的 cap.call 后，轮询立刻继续领走下一条命令并回包', async () => {
        installFetch();
        let confirm: (value: boolean) => void = () => undefined;
        const requestConfirm = (): Promise<boolean> =>
            new Promise<boolean>((resolve) => {
                confirm = resolve;
            });

        mount(<BridgeHost requestConfirm={requestConfirm} />);
        await flush();
        expect(polls.length).toBe(1);

        // 第一条：需确认的能力调用（会卡在 askConfirm 上）
        act(() => {
            polls[0]?.resolve(fakeResponse({ requestId: 'r1', method: 'cap.call', params: { name: 'demo.confirm' } }));
        });
        await flush();

        // 轮询不会被 r1 卡住：立刻又发了一条 poll
        expect(polls.length).toBe(2);

        // 第二条：只读能力清单 → 立刻回包
        act(() => {
            polls[1]?.resolve(fakeResponse({ requestId: 'r2', method: 'cap.list', params: {} }));
        });
        await flush();
        expect(replies.map((body) => body['requestId'])).toContain('r2');
        expect(replies.map((body) => body['requestId'])).not.toContain('r1');

        // 用户点确认 → r1 才回包
        confirm(true);
        await flush();
        expect(replies.map((body) => body['requestId'])).toContain('r1');
        const r1 = replies.find((body) => body['requestId'] === 'r1');
        expect(JSON.stringify(r1)).toContain('"status":"ok"');
    });
});
