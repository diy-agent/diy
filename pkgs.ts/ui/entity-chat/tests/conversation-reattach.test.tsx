// @vitest-environment happy-dom
// conversation-reattach.test.tsx —— 「navigate 后跨页常驻会话仍能收到事件」（批 17 u40）。
//
// 现场：页面能力 navigate 到 /settings/compact 时，`actions.navigate()` 把不在当前地址上的
// 会话 store dispose 掉（页面助手 `page-assistant` 也在内）；但组件里
// `useConversationOf(chatId)` 的 conversationOf 被按 chatId 记忆（React Compiler / useMemo），
// 组件重渲时不会再调用 → 被摘掉的 watch 永远挂不回来：
// 页面助手消息区永久停在「正在执行 1 步 · call_capability 在跑 Ns」，刷新才好。
//
// 判据：带着常驻组件 navigate 到工具页之后，页面助手的 watch 被重新挂上（再调一次 watch）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface WatchRecord {
    entityId: string;
    listener: (event: unknown) => void;
}

/** 假 ChatClient：记下 watch 的挂/摘（只测订阅生命周期，不碰网络） */
function makeClient() {
    const watched: WatchRecord[] = [];
    const unwatched: string[] = [];
    return {
        watched,
        unwatched,
        client: {
            chat: {
                list: async () => [],
                update: async () => ({}),
                bots: async () => [],
            },
            models: { list: async () => ({ providers: [], configured: true, modelConfigPath: '', snapshotMissing: false }) },
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: (entityId: string, listener: (event: unknown) => void) => {
                watched.push({ entityId, listener });
                return () => {
                    unwatched.push(entityId);
                };
            },
        },
    };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
    vi.resetModules();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(() => {
    act(() => {
        root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
});

describe('navigate 后跨页常驻会话重挂订阅', () => {
    it('页面助手 store 被 navigate dispose 后，组件 effect 立刻重新挂上 watch', async () => {
        const store = await import('../src/store');
        const { registerPage } = await import('../src/address');
        const React = await import('react');
        registerPage('settings');
        const fake = makeClient();
        store.setDiy2Client(fake.client as never);

        // 模拟一个跨页常驻组件（页面助手）：useConversationOf 让 conversationOf 只在 chatId 变时调用
        function Probe(): React.JSX.Element {
            const conversation = store.useConversationOf('page-assistant');
            const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
            return React.createElement('span', {}, state.speaking.join(','));
        }

        await act(async () => {
            root.render(React.createElement(Probe));
        });
        expect(fake.watched.map((w) => w.entityId)).toEqual(['page-assistant']);

        // 页面能力 navigate 到工具页（不是 chat 页 → chatId 算 ''，所有会话 store 都被 dispose）
        await act(async () => {
            store.actions.navigate({ page: 'settings', id: 'compact' });
        });
        expect(fake.unwatched).toContain('page-assistant');
        // 组件还挂着 → effect 随地址变化重跑 → 重新挂上常驻流
        expect(fake.watched.filter((w) => w.entityId === 'page-assistant')).toHaveLength(2);

        // 新挂上的流里收到事件会进 store（不再冻结）
        const last = fake.watched[fake.watched.length - 1];
        await act(async () => {
            last?.listener({ kind: 'running', botIds: ['b1'] });
        });
        expect(container.textContent).toBe('b1');
    });

    it('没有常驻组件的房间 store：navigate 掉了就掉着，不会被谁重新挂回来', async () => {
        const store = await import('../src/store');
        const { registerPage } = await import('../src/address');
        registerPage('settings');
        const fake = makeClient();
        store.setDiy2Client(fake.client as never);

        store.conversationOf('room-a');
        store.conversationOf('room-b');
        expect(fake.watched.map((w) => w.entityId)).toEqual(['room-a', 'room-b']);

        store.actions.navigate({ page: 'settings', id: 'compact' });
        expect(fake.unwatched).toEqual(expect.arrayContaining(['room-a', 'room-b']));
        expect(fake.watched).toHaveLength(2); // 没被重挂
    });
});
