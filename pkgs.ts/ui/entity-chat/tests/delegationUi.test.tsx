// delegationUi.test.tsx —— 委派子任务在「任务页 / 区域菜单 / 历史区」的收口（批 2，上线体检后补）。
//
// 钉住三件在线上暴露的设计缺口：
//   1. 子任务页的区域菜单不出「关闭任务」—— 子任务的生命期随父，给了入口点了只会被服务端拒；
//   2. 任务页能看归属并互跳：子任务页有父任务链接、父任务页列得出子任务链接，无关任务不渲染；
//   3. 历史区把已关闭的委派子任务缩进挂在父任务行下（不各自散成根行；父不在历史区时兜底当根）。
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';

import { chatMenuItems } from '../src/components/ConversationBar';
import { DelegationCard } from '../src/components/DelegationCard';
import type { Chat } from '../src/model';
import { historyRowsOf } from '../src/model';
import { actions, setDiy2Client } from '../src/store';

function chat(id: string, type: string, fields: Record<string, unknown> = {}): Chat {
    return { id, type, modelKey: 'm', members: [], name: id, ...fields } as unknown as Chat;
}

const chats: Chat[] = [
    chat('task:parent', 'task', { title: '父任务', status: 'open', number: 10, projectId: 'proj:diy' }),
    chat('task:child', 'task', {
        title: '子任务',
        status: 'open',
        number: 11,
        delegatedBy: 'task:parent',
        projectId: 'proj:diy',
    }),
    chat('task:plain', 'task', { title: '独立任务', status: 'open', number: 12, projectId: 'proj:diy' }),
];

beforeEach(async () => {
    setDiy2Client({
        chat: { list: async () => chats, bots: async () => [] },
        models: {
            list: async () => ({ providers: [], configured: true, modelConfigPath: '', snapshotMissing: false }),
        },
        load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
        watch: () => () => undefined,
        drafts: { list: async () => ({ drafts: [] }), put: async () => ({ updatedAt: 0 }), remove: async () => ({}) },
    } as never);
    actions.bootstrap();
    await new Promise((resolve) => setTimeout(resolve, 100));
});

describe('区域菜单：未关闭的子任务也有「关闭任务」（已完成由服务端放行，未完成明确拒绝）', () => {
    const items = (item: Chat): string[] => chatMenuItems(item, { onOpenSettings: () => undefined }).map((i) => i.key);

    it('普通未关闭任务仍有「关闭任务」', () => {
        expect(items(chats[2]!)).toContain('close');
        expect(items(chats[0]!)).toContain('close');
    });

    it('被委派的未关闭子任务也有「关闭任务」（服务端按「已完成」判：放行或说清差什么）', () => {
        expect(items(chats[1]!)).toContain('close');
        // 其余菜单项（房间设置）不动
        expect(items(chats[1]!)).toContain('settings');
    });
});

describe('DelegationCard：任务页看归属并互跳', () => {
    it('子任务页：指向父任务的链接', () => {
        const html = renderToStaticMarkup(<DelegationCard chat={chats[1]!} />);
        expect(html).toContain('/chat/task/parent');
        expect(html).toContain('父任务');
    });

    it('父任务页：列出它委派的子任务并带链接', () => {
        const html = renderToStaticMarkup(<DelegationCard chat={chats[0]!} />);
        expect(html).toContain('/chat/task/child');
        expect(html).toContain('子任务');
        // 独立的兄弟任务不该被算进来
        expect(html).not.toContain('/chat/task/plain');
    });

    it('没有父子关系的任务什么都不渲染（不白占一行）', () => {
        expect(renderToStaticMarkup(<DelegationCard chat={chats[2]!} />)).toBe('');
    });
});

describe('historyRowsOf：历史区把已关闭子任务挂在父行下', () => {
    it('按关闭时刻倒序，子 / 孙缩进跟在父任务行后面', () => {
        const closed = [
            chat('task:p', 'task', { status: 'closed', closedAt: 1000, number: 1 }),
            chat('task:c', 'task', { status: 'closed', closedAt: 1001, delegatedBy: 'task:p', number: 2 }),
            chat('task:g', 'task', { status: 'closed', closedAt: 1002, delegatedBy: 'task:c', number: 3 }),
            chat('task:x', 'task', { status: 'closed', closedAt: 2000, number: 4 }),
        ];
        expect(historyRowsOf(closed).map((row) => [row.chat.id, row.depth])).toEqual([
            ['task:x', 0],
            ['task:p', 0],
            ['task:c', 1],
            ['task:g', 2],
        ]);
    });

    it('父任务不在历史区（还开着 / 已删）时，子任务兜底当根，不藏丢', () => {
        const closed = [
            chat('task:orphan', 'task', { status: 'closed', closedAt: 5, delegatedBy: 'task:open-parent' }),
        ];
        expect(historyRowsOf(closed).map((row) => [row.chat.id, row.depth])).toEqual([['task:orphan', 0]]);
    });

    it('环保护：delegatedBy 成环时不无限循环', () => {
        const closed = [
            chat('task:a', 'task', { status: 'closed', closedAt: 2, delegatedBy: 'task:b' }),
            chat('task:b', 'task', { status: 'closed', closedAt: 1, delegatedBy: 'task:a' }),
        ];
        const rows = historyRowsOf(closed);
        expect(rows.map((row) => row.chat.id).sort()).toEqual(['task:a', 'task:b']);
    });
});
