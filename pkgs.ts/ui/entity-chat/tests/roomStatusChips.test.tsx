// @vitest-environment happy-dom
// roomStatusChips.test.tsx —— 标题栏那四颗「符号 + 数字」：数房间，不数席位。
//
// 用户 2026-11-29 定的口径：「指示器应该指出的是 room 状态，因为 room 有页面实体 url，
// 可以导航过去；投递状态/bot 都太小太细了」。这条测试就钉两件事：
//   1. 数字 = **房间数**（一个房间 2 个席位在跑，也只算 1）；
//   2. 点开 = 该类别的**房间列表**，点一行真的导航过去。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Room } from '../src/model';
import { actions, bootstrapStore, setDiy2Client, shellSnapshot } from '../src/store';

import { RoomStatusChips } from '../src/components/RoomStatusChips';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const rooms: Room[] = [
    { id: 'task:a', type: 'task', modelKey: 'm', data: { title: '甲任务', status: 'open' }, botIds: [] },
    { id: 'proj:b', type: 'project', modelKey: 'm', data: { name: '乙项目' }, botIds: [] },
];

let container: HTMLDivElement;
let root: Root;

const flush = async (): Promise<void> => {
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
};

beforeEach(async () => {
    setDiy2Client({
        rooms: {
            list: async () => [
                // 甲：2 个席位在跑（房间数应只算 1）+ 1 个提问
                { ...rooms[0], running: 2, pendingAsks: 1 },
                // 乙：有未读 + 上一轮出错
                { ...rooms[1], unread: 3, broken: 1 },
            ],
        },
        // 二级面板里每个房间的「继续 / 取消 ask」要读席位行（`botProfiles.rows`）
        botProfiles: { list: async () => [], rows: async () => ({ rows: [] }) },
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
        root.render(<RoomStatusChips />);
    });
    await flush();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const chip = (label: string): HTMLElement => {
    const el = [...container.querySelectorAll('button')].find((button) =>
        (button.getAttribute('aria-label') ?? '').startsWith(label),
    );
    if (el === undefined) throw new Error(`没找到「${label}」那一颗`);
    return el;
};

describe('标题栏的房间状态四颗', () => {
    it('四颗按房间数计数：2 个席位在跑也只算 1 个房间', async () => {
        expect(chip('等你回答').getAttribute('aria-label')).toBe('等你回答 1 个房间');
        expect(chip('上一轮出错').getAttribute('aria-label')).toBe('上一轮出错 1 个房间');
        // ← 关键：running=2 是**两个席位**，房间数仍然是 1
        expect(chip('在跑').getAttribute('aria-label')).toBe('在跑 1 个房间');
        expect(chip('有未读').getAttribute('aria-label')).toBe('有未读 1 个房间');
    });

    it('四颗常显（含 0），符号 + 数字并排，没有图标角标那种叠层', async () => {
        for (const label of ['等你回答', '上一轮出错', '在跑', '有未读']) {
            expect(chip(label).textContent ?? '').toMatch(/[?!▶●]\d/);
        }
    });

    it('点开某颗 = 该类别的房间列表；点一行真的导航过去', async () => {
        await act(async () => {
            chip('等你回答').click();
        });
        await flush();
        const panel = document.querySelector('[aria-label="等你回答的房间"]');
        if (panel === null) throw new Error('没打开房间列表');
        expect(panel.textContent).toContain('甲任务');
        expect(panel.textContent).not.toContain('乙项目');

        const row = [...panel.querySelectorAll('button')].find((button) => button.textContent?.includes('甲任务'));
        if (row === undefined) throw new Error('列表里没有甲任务');
        await act(async () => {
            row.click();
        });
        await flush();
        // 导航真的改变了地址（room 页 + 这个房间 id）
        expect(shellSnapshot().address.id).toBe('task:a');
    });
});
