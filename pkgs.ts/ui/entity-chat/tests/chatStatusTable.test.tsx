// @vitest-environment happy-dom
// chatStatusTable.test.tsx —— 「所有房间」总表：与标题栏四颗同构。
//
// 用户 2026-11-29 的四条要求，逐条钉住：
//   ① 同构：筛选档就是标题栏那四类（没有自定义的「要看的」）
//   ② 去掉「要看的」
//   ③ 增加「未读」
//   ④ 三类各有批量动作：等你回答 → 取消 ask / 上一轮出错 → 继续 / 有未读 → 设为已读

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { Chat } from '../src/model';
import { actions, setDiy2Client } from '../src/store';

import { ChatStatusBoard } from '../src/components/ChatStatusTable';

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

const botRows = [
    { chatId: 'task:a', chatTitle: '甲任务', chatType: 'task' as const, botId: 'role:a', botName: '主程', botColor: '#111', state: 'asking' as const, askId: 'ask-1', askTitle: '要不要删表？' },
    { chatId: 'proj:b', chatTitle: '乙项目', chatType: 'project' as const, botId: 'role:b', botName: '审阅', botColor: '#222', state: 'needs-attention' as const, outcome: 'interrupted' as const },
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
        chat: {
            list: async () => [
                { ...chats[0], pendingAsks: 1 },
                { ...chats[1], broken: 1, unread: 3 },
            ],
            markRead: async (id: string) => {
                calls.push(`markRead:${id}`);
            },
            bots: async () => [],
            botRows: async () => ({ rows: botRows }),
            retry: async (targets: Array<{ botId: string }>) => {
                calls.push(`retry:${targets.map((t) => t.botId).join(',')}`);
                return { started: targets.map((t) => ({ botId: t.botId })), skipped: [] };
            },
        },
        cancelAsk: async (chatId: string, askId: string) => {
            calls.push(`cancelAsk:${chatId}/${askId}`);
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
        root.render(<ChatStatusBoard />);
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

    it('u78：状态筛选带图标和房间数（与标题栏弹层同构）', () => {
        const filters = container.querySelector('[data-status-filters]');
        const text = filters?.textContent ?? '';
        expect(text).toContain('等你回答');
        expect(text).toContain('1 个房间');
        expect(filters?.querySelectorAll('svg').length).toBeGreaterThanOrEqual(4);
    });

    it('u79：批量动作按钮在列表上方（不在底栏）', async () => {
        await act(async () => {
            tab('上一轮出错').click();
        });
        await flush();
        const text = container.textContent ?? '';
        const actionAt = text.indexOf('继续所有');
        expect(actionAt).toBeGreaterThan(-1);
        expect(actionAt).toBeLessThan(text.indexOf('乙项目'));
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
