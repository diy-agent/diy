// @vitest-environment happy-dom
// chatStatusChips.test.tsx —— 标题栏那颗「实例状态」图标（2026-12-22 版）。
//
// 口径：一颗图标按状态着色 + 两个角标（? = 等你答 / 蓝点 = 未读）；数字不常驻，点开弹层看
// 四类各几个房间。计数仍按 **chat**（一个房间 2 个席位在跑也只算 1 个房间）。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Chat } from '../src/model';
import { actions, setDiy2Client } from '../src/store';

import { ChatStatusChips } from '../src/components/ChatStatusChips';

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const chats: Chat[] = [
    ({
	id: 'task:a',
	type: 'task',
	modelKey: 'm',
	title: '甲任务',
	status: 'open',
	botIds: []
}),
    ({
	id: 'proj:b',
	type: 'project',
	modelKey: 'm',
	name: '乙项目',
	botIds: []
}),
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
        chat: {
            list: async () => [
                // 甲：2 个席位在跑（房间数应只算 1）+ 1 个提问
                { ...chats[0], running: 2, pendingAsks: 1 },
                // 乙：有未读 + 上一轮出错
                { ...chats[1], unread: 3, broken: 1 },
            ],
            bots: async () => [],
            botRows: async () => ({ rows: [] }),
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
        root.render(<ChatStatusChips />);
    });
    await flush();
});

afterEach(() => {
    act(() => root.unmount());
    container.remove();
});

const statusButton = (): HTMLElement => {
    const el = container.querySelector<HTMLElement>('button[aria-label^="房间状态"]');
    if (el === null) throw new Error('没找到标题栏状态图标');
    return el;
};

describe('标题栏状态图标（一颗）', () => {
    it('按房间计数：2 个席位在跑也只算 1 个房间', () => {
        expect(statusButton().getAttribute('aria-label')).toBe(
            '房间状态：等你回答 1 · 上一轮出错 1 · 在跑 1 · 有未读 1 个房间',
        );
    });

    it('颜色按优先级：有出错 → 红（压过在跑）', () => {
        expect(statusButton().className).toContain('text-destructive');
    });

    it('图标 + ? 角标 + 未读徽标（与任务图标同一套附着小图）', () => {
        const btn = statusButton();
        // Activity + CircleHelp（? 角标）
        expect(btn.querySelectorAll('svg').length).toBeGreaterThanOrEqual(2);
        expect(btn.querySelector('[aria-label="有提问等你回答"]')).not.toBeNull();
        const unread = btn.querySelector('[aria-label="有未读消息"]');
        expect(unread).not.toBeNull();
        // 标题栏那颗按「房间数」聚合（乙 1 个有未读房间；不把 3 条消息累加）
        expect(unread?.textContent).toBe('1');
    });

    it('点开弹层 = 四类房间数；点「所有房间」回调宿主导航', async () => {
        const onOpenAll = vi.fn();
        await act(async () => {
            root.render(<ChatStatusChips onOpenAll={onOpenAll} />);
        });
        await act(async () => {
            statusButton().click();
        });
        await flush();
        const panel = document.querySelector('[aria-label="房间状态汇总"]');
        if (panel === null) throw new Error('没打开弹层');
        expect(panel.textContent).toContain('等你回答');
        expect(panel.textContent).toContain('1 个房间');
        const all = [...panel.querySelectorAll('button')].find((b) => b.textContent?.includes('所有房间'));
        if (all === undefined) throw new Error('没有所有房间入口');
        await act(async () => {
            all.click();
        });
        expect(onOpenAll).toHaveBeenCalledOnce();
    });
});
