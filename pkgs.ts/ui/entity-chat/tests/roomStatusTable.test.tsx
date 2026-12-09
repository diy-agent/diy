// @vitest-environment happy-dom
// roomStatusTable.test.tsx —— 「所有房间」总表：与标题栏四颗同构。
//
// 用户 2026-11-29 的四条要求，逐条钉住：
//   ① 同构：筛选档就是标题栏那四类（没有自定义的「要看的」）
//   ② 去掉「要看的」
//   ③ 增加「未读」
//   ④ 三类各有批量动作：等你回答 → 取消 ask / 上一轮出错 → 继续 / 有未读 → 设为已读

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Room } from '../src/model';
import { actions, bootstrapStore, setDiy2Client } from '../src/store';

import { RoomStatusBoard } from '../src/components/RoomStatusTable';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const rooms: Room[] = [
    { id: 'task:a', type: 'task', modelKey: 'm', data: { title: '甲任务', status: 'open' }, botIds: [] },
    { id: 'proj:b', type: 'project', modelKey: 'm', data: { name: '乙项目' }, botIds: [] },
];

const botRows = [
    { roomId: 'task:a', roomTitle: '甲任务', roomType: 'task' as const, botId: 'role:a', botName: '主程', botColor: '#111', state: 'asking' as const, askId: 'ask-1', askTitle: '要不要删表？' },
    { roomId: 'proj:b', roomTitle: '乙项目', roomType: 'project' as const, botId: 'role:b', botName: '审阅', botColor: '#222', state: 'needs-attention' as const, outcome: 'interrupted' as const },
];

let container: HTMLDivElement;
let root: Root;
const calls: string[] = [];

const flush = async (): Promise<void> => {
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
};

beforeEach(async () => {
    calls.length = 0;
    setDiy2Client({
        rooms: {
            list: async () => [
                { ...rooms[0], pendingAsks: 1 },
                { ...rooms[1], broken: 1, unread: 3 },
            ],
            markRead: async (id: string) => {
                calls.push(`markRead:${id}`);
            },
        },
        // 2026-12-09：这组接口从 `botProfiles` 改名到 `bots`（bot_profiles 表已删）；
        // 测试还 mock 着旧名 ⇒ rows 永远是空、批量动作没有目标，两条用例一直红。
        bots: {
            list: async () => [],
            rows: async () => ({ rows: botRows }),
            retry: async (targets: Array<{ roomId: string; botId: string }>) => {
                calls.push(`retry:${targets.map((t) => `${t.roomId}/${t.botId}`).join(',')}`);
                return { started: [{ roomId: targets[0]!.roomId, botIds: targets.map((t) => t.botId) }], skipped: [] };
            },
        },
        cancelAsk: async (roomId: string, askId: string) => {
            calls.push(`cancelAsk:${roomId}/${askId}`);
        },
        models: { list: async () => ({ providers: [] }) },
        load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
        watch: () => () => undefined,
        subscribeActivity: () => () => undefined,
        drafts: { list: async () => ({ drafts: [] }), put: async () => ({ updatedAt: 0 }), remove: async () => ({}) },
    } as never);
    actions.bootstrap();
    await new Promise((resolve) => setTimeout(resolve, 0));

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
        root.render(<RoomStatusBoard />);
    });
    await flush();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const tab = (label: string): HTMLElement => {
    const el = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes(label));
    if (el === undefined) throw new Error(`没找到「${label}」`);
    return el;
};

describe('所有房间总表', () => {
    it('筛选档与标题栏四颗同构：全部 + 等你回答 / 上一轮出错 / 在跑 / 有未读，没有「要看的」', () => {
        const text = container.textContent ?? '';
        for (const label of ['全部', '等你回答', '上一轮出错', '在跑', '有未读']) {
            expect(text).toContain(label);
        }
        // ← 用户明确要求去掉的那一档
        expect(text).not.toContain('要看的');
    });

    it('两个房间各占一行，四列都能读到自己的数', () => {
        const text = container.textContent ?? '';
        expect(text).toContain('甲任务');
        expect(text).toContain('乙项目');
        // 甲有 1 个提问、乙有 3 条未读 —— 四列是行内渲染的，这里只确认行都在
        expect(container.querySelectorAll('[data-slot="checkbox"], [role="checkbox"]').length).toBeGreaterThan(0);
    });

    it('切到「有未读」只剩有未读的房间（筛选真的在筛）', async () => {
        await act(async () => {
            tab('有未读').click();
        });
        await flush();
        const text = container.textContent ?? '';
        expect(text).toContain('乙项目');
        expect(text).not.toContain('甲任务');
    });

    it('「上一轮出错」档的批量动作是「继续所有」：点了真的调用 retry', async () => {
        await act(async () => {
            tab('上一轮出错').click();
        });
        await flush();
        const all = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('继续所有'));
        if (all === undefined) throw new Error('没找到「继续所有」');
        await act(async () => {
            all.click();
        });
        await flush();
        expect(calls.some((call) => call.startsWith('retry:'))).toBe(true);
    });

    it('「有未读」档的批量动作是「全部已读」：点了真的调 markRead', async () => {
        await act(async () => {
            tab('有未读').click();
        });
        await flush();
        const all = [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('全部已读'));
        if (all === undefined) throw new Error('没找到「全部已读」');
        await act(async () => {
            all.click();
        });
        await flush();
        expect(calls).toContain('markRead:proj:b');
    });

    it('「等你回答」档的批量动作是「取消所有 ask」', async () => {
        await act(async () => {
            tab('等你回答').click();
        });
        await flush();
        const all = [...container.querySelectorAll('button')].find((button) =>
            button.textContent?.includes('取消所有 ask'),
        );
        if (all === undefined) throw new Error('没找到「取消所有 ask」');
        await act(async () => {
            all.click();
        });
        await flush();
        expect(calls).toContain('cancelAsk:task:a/ask-1');
    });
});
