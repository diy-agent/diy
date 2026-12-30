// watchSync.test.ts —— 页面「状态同步」兜底（2026-12-30）：
//   ① 切回一个建过 store 的房间：就地重拉一次快照（ask 卡片 / 半截输出当场补齐，不等流往返）；
//   ② chat.list 投影与当前房间会话流对不上（一边漏了事件）→ 主动重拉当前房间快照，两边收敛。
//
// 症状背景：侧栏有 ask 图标、进聊天却没有任何提问卡片，刷新才对；聊天输出停在半截，刷新后看到
// 其实早就输出完了 —— 两条都是「实时流少了事件，而缓存里的状态没人再对账」。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const EMPTY_CATALOG = { providers: [], configured: true, modelConfigPath: '', snapshotMissing: false };

function installFakeEnv(): void {
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined });
    vi.stubGlobal('window', {
        addEventListener: () => undefined,
        location: { pathname: '/' },
        history: { pushState: () => undefined, replaceState: () => undefined },
    });
}

const roomA = { id: 'room-a', type: 'task', title: 'A', status: 'open', botId: '' } as never;
const roomB = { id: 'room-b', type: 'task', title: 'B', status: 'open', botId: '' } as never;

function askOf(askId: string): Record<string, unknown> {
    return {
        askId,
        at: 1,
        owner: 'b1',
        questions: [{ id: 'q1', question: `${askId} 问什么？`, kind: 'text' }],
    };
}

/** 最小 item（只要 seq 让快照算成「热」、时间线能挂住 ask 卡片就够） */
function itemOf(id: string): Record<string, unknown> {
    return {
        id,
        seq: 1,
        at: 1,
        turn: 1,
        turnId: 'turn-1',
        status: 'done',
        type: 'chat',
        author: { id: 'human:我', name: '我', role: 'human' },
        source: { kind: 'human' },
        scope: 'public',
        target: { how: 'explicit', recipients: [] },
        data: { text: 'hi' },
    };
}

interface FakeState {
    asks: Record<string, Array<Record<string, unknown>>>;
    /** chat.list 投影里的 pendingAsks（侧栏 ? 的来源） */
    pendingAsks: Record<string, number>;
    loads: Record<string, number>;
}

function makeClient(state: FakeState) {
    const watched: Array<{ entityId: string; listener: (event: unknown) => void }> = [];
    const unwatched: string[] = [];
    return {
        watched,
        unwatched,
        client: {
            chat: {
                list: async () =>
                    [roomA, roomB].map((chat) => {
                        const id = (chat as { id: string }).id;
                        const count = state.pendingAsks[id] ?? 0;
                        return count > 0 ? { ...(chat as object), pendingAsks: count } : chat;
                    }),
                get: async () => null,
                update: async () => ({}),
                bots: async () => [],
                setModel: async () => ({}),
            },
            works: { list: async () => ({ works: [] }), update: async () => ({}), remove: async () => ({}) },
            projects: { update: async () => ({}), remove: async () => ({}) },
            models: { list: async () => EMPTY_CATALOG },
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
            load: async (entityId: string) => {
                state.loads[entityId] = (state.loads[entityId] ?? 0) + 1;
                return {
                    items: [itemOf(`${entityId}-i1`)],
                    deliveries: [],
                    asks: state.asks[entityId] ?? [],
                    answeredAsks: [],
                };
            },
            watch: (entityId: string, listener: (event: unknown) => void) => {
                watched.push({ entityId, listener });
                return () => {
                    unwatched.push(entityId);
                };
            },
        },
    };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
    vi.resetModules();
    installFakeEnv();
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

async function boot(state: FakeState) {
    const store = await import('../src/store');
    const fake = makeClient(state);
    store.setDiyClient(fake.client as never);
    store.actions.bootstrap();
    await flush();
    await flush();
    return { store, fake };
}

describe('refresh 并发防乱序', () => {
    it('旧 refresh 的晚到回包不覆盖新 refresh 的结果；旧调用等新的一次落地才 resolve', async () => {
        const resolvers: Array<(chats: unknown[]) => void> = [];
        const client = {
            chat: {
                list: () => new Promise<unknown[]>((resolve) => resolvers.push(resolve)),
                get: async () => null,
                update: async () => ({}),
                bots: async () => [],
                setModel: async () => ({}),
            },
            works: { list: async () => ({ works: [] }), update: async () => ({}), remove: async () => ({}) },
            projects: { update: async () => ({}), remove: async () => ({}) },
            models: { list: async () => EMPTY_CATALOG },
            drafts: { list: async () => ({ drafts: [] }), put: async () => ({ updatedAt: 0 }), remove: async () => ({}) },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
        };
        const store = await import('../src/store');
        store.setDiyClient(client as never);

        const project = (id: string, name: string) => ({ id, type: 'project', name, botId: '' });

        // 首屏
        store.actions.bootstrap();
        await flush();
        resolvers[0]!([project('proj:a', 'A')]);
        await flush();
        await flush();
        expect(store.shellSnapshot().loaded).toBe(true);
        expect(store.shellSnapshot().chats.map((chat) => chat.id)).toEqual(['proj:a']);

        // 两次 refresh 并发：先发的 r1 晚回（旧数据），后发的 r2 先回（新数据）
        let r1Done = false;
        const r1 = store.actions.refresh().then(() => {
            r1Done = true;
        });
        const r2 = store.actions.refresh();
        expect(resolvers).toHaveLength(3);
        resolvers[2]!([project('proj:a', 'A'), project('proj:b', 'B')]);
        await r2;
        expect(store.shellSnapshot().chats.map((chat) => chat.id)).toEqual(['proj:a', 'proj:b']);

        // r1（旧）：回包已晚，但不得把 chats 盖回只有 proj:a
        resolvers[1]!([project('proj:a', 'A')]);
        await r1;
        expect(r1Done).toBe(true);
        expect(store.shellSnapshot().chats.map((chat) => chat.id)).toEqual(['proj:a', 'proj:b']);
    });
});

describe('watch / 状态同步兜底', () => {
    it('切走再切回一个建过 store 的房间：进房间就地重拉快照，补上离开期间到的 ask', async () => {
        const state: FakeState = { asks: {}, pendingAsks: {}, loads: {} };
        const { store } = await boot(state);
        // bootstrap 落在第一个房间（room-a）；先去 room-b 再回 room-a 让 watchActivity 走上
        store.actions.navigate({ page: 'chat', id: 'room-b' });
        store.actions.navigate({ page: 'chat', id: 'room-a' });
        await flush();
        await flush();
        expect(store.conversationOf('room-a').get().asks).toHaveLength(0);
        const before = state.loads['room-a'] ?? 0;

        // 离开 room-a（订阅被摘掉），期间来了一个提问
        store.actions.navigate({ page: 'chat', id: 'room-b' });
        await flush();
        state.asks['room-a'] = [askOf('ask-1')];

        // 切回 room-a：不等流 ready，进房间就地重拉 → 卡片回来
        store.actions.navigate({ page: 'chat', id: 'room-a' });
        await flush();
        await flush();
        expect(state.loads['room-a']).toBeGreaterThan(before);
        expect(store.conversationOf('room-a').get().asks.map((ask) => ask.askId)).toEqual(['ask-1']);
    });

    it('侧栏投影说有 ask、当前房间会话流里没有（漏了事件）→ refresh 自动重拉房间快照收敛', async () => {
        const state: FakeState = { asks: {}, pendingAsks: {}, loads: {} };
        const { store } = await boot(state);
        store.actions.navigate({ page: 'chat', id: 'room-b' });
        store.actions.navigate({ page: 'chat', id: 'room-a' });
        await flush();
        await flush();
        // 热了（快照有一条 item）+ 当前流没收到 ask
        expect(store.conversationOf('room-a').get().asks).toHaveLength(0);

        // 服务端投影说 room-a 有 1 个待答，而快照拉到时会带上它
        state.pendingAsks['room-a'] = 1;
        state.asks['room-a'] = [askOf('ask-2')];
        const before = state.loads['room-a'] ?? 0;

        await store.actions.refresh();
        await flush();
        await flush();
        expect(state.loads['room-a']).toBeGreaterThan(before);
        expect(store.conversationOf('room-a').get().asks.map((ask) => ask.askId)).toEqual(['ask-2']);
    });
});
