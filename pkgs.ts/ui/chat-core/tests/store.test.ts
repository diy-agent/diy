import { describe, expect, it } from 'vitest';
import { ConversationStore } from '../src/store';
import type { ChatClient } from '../src/client';
import type { Snapshot, StreamEvent } from '../src/types';

const emptySnapshot: Snapshot = { items: [], deliveries: [], asks: [] };

function fakeClient(loads: Array<Snapshot | Error>) {
    const watchers: Array<(event: StreamEvent) => void> = [];
    const unsubscribed: string[] = [];
    /** 每次 load 传的 limit（`undefined` = 服务端默认；`0` = 全量）—— 用来钉「不要一次全量」 */
    const limits: Array<number | undefined> = [];
    let calls = 0;
    const client: ChatClient = {
        load: async (_entityId, options) => {
            limits.push(options?.limit);
            const next = loads[Math.min(calls, loads.length - 1)]!;
            calls += 1;
            if (next instanceof Error) throw next;
            return next;
        },
        post: async () => undefined,
        watch: (entityId, onEvent) => {
            watchers.push(onEvent);
            return () => unsubscribed.push(entityId);
        },
    };
    return { client, watchers, loads: () => calls, limits, unsubscribed };
}

describe('ConversationStore', () => {
    it('构造时加载失败，首次 ready 后自动补拉（后端晚于页面起来也能接上）', async () => {
        const { client, watchers } = fakeClient([new Error('502'), emptySnapshot]);
        const store = new ConversationStore(client, 'proj:x');
        store.reload();
        await Promise.resolve();
        await Promise.resolve();
        expect(store.get().error).toContain('502');

        // 后端起来了，常驻流连上 → 必须重拉，否则这个房间永远是空的
        watchers[0]!({ kind: 'ready' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(store.get().error).toBeUndefined();
    });

    it('每条流都以 ready 开头 → 一律重拉快照（首次也要，填快照与流建立之间的缺口）', async () => {
        const { client, watchers, loads } = fakeClient([emptySnapshot]);
        const store = new ConversationStore(client, 'proj:x');
        store.reload();
        await Promise.resolve();
        await Promise.resolve();
        expect(loads()).toBe(1);
        watchers[0]!({ kind: 'ready' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(loads()).toBe(2);
    });

    it('快照早于流建立时漏掉的 ask：首帧 ready 重拉后补进 state', async () => {
        const withAsk = {
            items: [],
            deliveries: [],
            asks: [
                {
                    askId: 'ask-1',
                    at: 1,
                    owner: 'b1',
                    questions: [{ id: 'q1', question: '选哪个？', kind: 'choice', options: [{ value: 'a', label: 'A' }] }],
                },
            ],
        } as unknown as Snapshot;
        const { client, watchers } = fakeClient([emptySnapshot, withAsk]);
        const store = new ConversationStore(client, 'proj:x');
        store.reload();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(store.get().asks).toHaveLength(0);

        // 服务端流开起来了（首帧 ready）→ 重拉快照 → 提问卡片回来
        watchers[0]!({ kind: 'ready' });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(store.get().asks.map((entry) => entry.askId)).toEqual(['ask-1']);
    });

    it('keepalive / 认不出的帧不产生状态变更（不通知订阅者）', async () => {
        const { client, watchers } = fakeClient([emptySnapshot]);
        const store = new ConversationStore(client, 'proj:x');
        let notified = 0;
        store.subscribe(() => {
            notified += 1;
        });
        const before = store.get();
        watchers[0]!({ kind: 'keepalive' } as unknown as StreamEvent);
        expect(store.get()).toBe(before);
        expect(notified).toBe(0);
    });

    it('dispose：退掉常驻订阅（连接是共用的，没有「收掉这个房间的连接」这回事）', () => {
        const { client, unsubscribed } = fakeClient([emptySnapshot]);
        const store = new ConversationStore(client, 'proj:x');
        store.dispose();
        expect(unsubscribed).toEqual(['proj:x']);
    });
});

describe('ConversationStore.send', () => {
    it('首条事件到达即 resolve（不用等整轮结束），UI 才能只在这时清草稿', async () => {
        let unblock: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
            unblock = resolve;
        });
        const client: ChatClient = {
            load: async () => emptySnapshot,
            post: async (_entityId, _command, onEvent) => {
                onEvent({ kind: 'ready' });
                await gate;
            },
        };
        const store = new ConversationStore(client, 'proj:x');
        await store.send('一句话');
        unblock?.();
    });

    it('没建流就失败时 reject（UI 据此把文字留在输入框）', async () => {
        const client: ChatClient = {
            load: async () => emptySnapshot,
            post: async () => {
                throw new Error('502');
            },
        };
        const store = new ConversationStore(client, 'proj:x');
        await expect(store.send('一句话')).rejects.toThrow('502');
        expect(store.get().error).toContain('502');
    });

    it('本地 abort 不算发送失败（消息可能已经到后端，别恢复成草稿）', async () => {
        const client: ChatClient = {
            load: async () => emptySnapshot,
            post: async () => {
                throw new Error('This operation was aborted');
            },
        };
        const store = new ConversationStore(client, 'proj:x');
        await expect(store.send('一句话')).resolves.toBeUndefined();
        expect(store.get().error).toBeUndefined();
    });

    it('发送失败后 running 回到原值（不再卡在「运行中」→ 发送框变停止按钮、发不出去）', async () => {
        const client: ChatClient = {
            load: async () => emptySnapshot,
            post: async () => {
                throw new Error('502');
            },
        };
        const store = new ConversationStore(client, 'proj:x');
        await expect(store.send('一句话')).rejects.toThrow('502');
        expect(store.get().error).toContain('502');
        expect(store.get().running).toBe(false);
    });

    it('cancel 不乐观置 running（本来没在跑时按停止不会反过来卡成运行中）', async () => {
        const client: ChatClient = {
            load: async () => emptySnapshot,
            post: async (_entityId, _command, onEvent) => {
                onEvent({ kind: 'done' });
            },
        };
        const store = new ConversationStore(client, 'proj:x');
        const seenRunning: boolean[] = [];
        store.subscribe(() => seenRunning.push(store.get().running));
        store.cancel();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(seenRunning).not.toContain(true);
        expect(store.get().running).toBe(false);
    });

    it('空消息直接 resolve，不会发请求', async () => {
        let calls = 0;
        const client: ChatClient = {
            load: async () => emptySnapshot,
            post: async () => {
                calls += 1;
            },
        };
        const store = new ConversationStore(client, 'proj:x');
        await store.send('   ');
        expect(calls).toBe(0);
    });
});

describe('loadMore —— 不一次拉全量（几百兆的会话也不该炸）', () => {
    const withItems = (n: number): Snapshot => ({
        items: Array.from({ length: n }, (_, i) => ({ id: `i${i}`, kind: 'chat' as const })) as never,
        deliveries: [],
        asks: [],
    });

    it('已加载 400 条 → 再点一次只请求 800，不是全量', async () => {
        const { client, limits } = fakeClient([withItems(400), withItems(800)]);
        const store = new ConversationStore(client, 'proj:x');
        store.reload();
        await new Promise((r) => setTimeout(r, 0));
        expect(limits).toEqual([undefined]);

        store.loadMore();
        await new Promise((r) => setTimeout(r, 0));
        expect(limits).toEqual([undefined, 800]);
        // 关键：**没有** 0（全量）
        expect(limits).not.toContain(0);
    });

    it('还没拉到任何东西时点它，至少请求 400（不是 0 = 全量）', async () => {
        const { client, limits } = fakeClient([withItems(0), withItems(400)]);
        const store = new ConversationStore(client, 'proj:x');
        store.loadMore();
        await new Promise((r) => setTimeout(r, 0));
        expect(limits).toEqual([400]);
    });

    it('翻倍能一路点到全部（400 → 800 → 1600 → 3200 → 6400）', async () => {
        const snapshots = [400, 800, 1600, 3200, 6400].map((n) => withItems(n));
        const { client, limits } = fakeClient([snapshots[0]!, ...snapshots.slice(1)]);
        const store = new ConversationStore(client, 'proj:x');
        store.reload();
        await new Promise((r) => setTimeout(r, 0));
        for (let i = 0; i < 4; i += 1) {
            store.loadMore();
            await new Promise((r) => setTimeout(r, 0));
        }
        expect(limits.slice(1)).toEqual([800, 1600, 3200, 6400]);
    });
});
