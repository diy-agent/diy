// navigateToNewEntity.test.ts —— 「刚建出来的实体，跳得过去」（2026-12-05 用户实测报的 bug）。
//
// 症状：新建一个实体之后**页面不动**。原因不是导航没调，而是导航调早了：
//
//   `navigate()` 会把地址拿去当前 `state.chats` 反查容器（`isKnown`），查不到就当坏地址
//   **静默落回第一个房间**。而刚建出来的 chat 要等服务端列表下一次回来才进列表
//   （慢的时候是 30s 轮询）—— 于是「建完跳过去」= 原地不动。
//
// 所以这里锁两条，缺一条这个 bug 就复活：
//   1. 直接 `navigate` 到列表里没有的实体 → 确实落回原处（这是**现象的来源**，不是要修的行为）；
//   2. `openEntity` → 先刷列表，实体进列表之后再跳，地址停在实体自己的页上。
//
// 用假 `window.history` 记地址：store 只做 `typeof window !== 'undefined'` 检查，
// 与 poll.test.ts 同一套替身，不引 jsdom。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const EMPTY_CATALOG = { providers: [], configured: true, modelConfigPath: '', snapshotMissing: false };

/** 地址栏替身：pushState / replaceState 都记下来，断言「最后停在哪儿」 */
let path = '';
function installFakeEnv(): void {
    const record = (url: string): void => {
        path = url;
    };
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener: () => undefined });
    vi.stubGlobal('window', {
        addEventListener: () => undefined,
        location: { pathname: '/' },
        history: { pushState: (_s: unknown, _t: unknown, url: string) => record(url), replaceState: (_s: unknown, _t: unknown, url: string) => record(url) },
    });
}

const taskChat = { id: 'task:t-001', type: 'task', ...{ title: '一个任务', status: 'open' }, botId: '' } as never;
const newProject = { id: 'proj:demo', type: 'project', ...{ name: '刚建的项目' }, botId: '' } as never;

/**
 * 服务端替身：`withNew` 之前是「任务还没建出来」的列表，之后才是「建出来了」。
 * `chatsList` 数一下被拉了几次 —— 这就是「有没有先刷新」的判据。
 */
function clientOf(state: { withNew: boolean; chatsList: number }) {
    return {
        chat: {
            list: async () => {
                state.chatsList += 1;
                return state.withNew ? [taskChat, newProject] : [taskChat];
            },
            update: async () => ({}),
            bots: async () => [],
        },
        models: { list: async () => EMPTY_CATALOG },
        drafts: { list: async () => ({ drafts: [] }), put: async () => ({ updatedAt: 0 }), remove: async () => ({}) },
        load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
        watch: () => () => undefined,
    } as never;
}

beforeEach(() => {
    path = '';
    vi.resetModules();
    installFakeEnv();
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
});

async function bootstrapWith(state: { withNew: boolean; chatsList: number }) {
    const store = await import('../src/store');
    store.setDiy2Client(clientOf(state));
    store.actions.bootstrap();
    // 首屏那次 refresh 的三个接口都是微任务：冲干净
    await new Promise((resolve) => setTimeout(resolve, 0));
    return store;
}

describe('打开刚建出来的实体', () => {
    it('直接 navigate 到列表里没有的实体：会落回原处（这就是「页面不动」的来源）', async () => {
        const store = await bootstrapWith({ withNew: false, chatsList: 0 });
        path = '/task/t-001';
        store.navigate({ page: 'project', id: 'demo' });
        // 地址栏没被改成新实体（被当坏地址吞掉）
        expect(path).toBe('/task/t-001');
    });

    it('openEntity：先拉一次列表，实体进列表之后再跳，地址停在它的页上', async () => {
        const state = { withNew: false, chatsList: 0 };
        const store = await bootstrapWith(state);
        const before = state.chatsList;
        // 这一刻服务端已经建好了项目（现实中是创建 RPC 返回之后）
        state.withNew = true;

        await store.openEntity({ page: 'project', id: 'demo' });

        expect(state.chatsList).toBeGreaterThan(before); // 确实先刷了
        expect(path).toBe('/project/demo');
        expect(store.shellSnapshot().address).toEqual({ page: 'project', id: 'demo' });
        // 反解到了容器 id：后面订话题 / 看消息都指着这间 chat
        expect(store.shellSnapshot().selectedId).toBe('proj:demo');
    });

    it('刷新失败也照样跳（地址先对，页自己去查数据）', async () => {
        const store = await import('../src/store');
        store.setDiy2Client({
            ...(clientOf({ withNew: false, chatsList: 0 }) as Record<string, unknown>),
            chat: {
                list: async () => {
                    throw new Error('后端刚重启');
                },
            },
        } as never);
        store.actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 0));
        // 首屏失败 → chats 为空 → `isKnown` 对实体页一律放行（那时「不存在」只是还没拉回来）
        await store.openEntity({ page: 'project', id: 'demo' });
        expect(path).toBe('/project/demo');
    });
});
