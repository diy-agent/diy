// delegationUi.test.tsx —— 区域菜单的「关闭任务」入口（普通任务）。旧委派子任务的
// DelegationCard / delegatedBy 树形归拢已随 delegates 边退役删除；这里只保留菜单口径。
import { beforeEach, describe, expect, it } from 'vitest';

import { chatMenuItems } from '../src/components/ConversationBar';
import type { Chat } from '../src/model';
import { actions, setDiyClient } from '../src/store';

function chat(id: string, type: string, fields: Record<string, unknown> = {}): Chat {
    return { id, type, modelKey: 'm', members: [], name: id, ...fields } as unknown as Chat;
}

const chats: Chat[] = [
    chat('task:open', 'task', { title: '未关闭任务', status: 'open', number: 10, projectId: 'proj:diy' }),
    chat('task:closed', 'task', {
        title: '已关闭任务',
        status: 'closed',
        closedAt: 100,
        number: 11,
        projectId: 'proj:diy',
    }),
];

beforeEach(async () => {
    setDiyClient({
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

describe('区域菜单：未关闭的任务有「关闭任务」与房间设置', () => {
    const items = (item: Chat): string[] => chatMenuItems(item, { onOpenSettings: () => undefined }).map((i) => i.key);

    it('普通未关闭任务仍有「关闭任务」', () => {
        expect(items(chats[0]!)).toContain('close');
        expect(items(chats[0]!)).toContain('settings');
    });
});
