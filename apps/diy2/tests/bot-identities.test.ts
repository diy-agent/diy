// tests/bot-identities.test.ts —— 房间身份表必须同时认 profile id 与实例 id。
//
// 回归（2026-11-29）：028 之后房间成员换成 `bot-<领域>`，但 server 的身份表仍只给 profile，
// `RoomActor.members()` 全部落空 → 发消息报 `room has no bot`。这里直接打装配用的纯函数，
// 不起整台 app、不碰模型。

import { openStore } from '@diy-agent/entity-runtime';

import { describe, expect, it } from 'vitest';

import { botIdentitiesOf } from '../server/bot-identities';

describe('房间身份表', () => {
    it('profile 与领域实例并存，实例沿用出生模板的名字 / 颜色', () => {
        const store = openStore(':memory:');
        store.upsertBotProfile({
            id: 'bot-profile-task',
            type: 'task',
            name: '任务助手',
            color: '#abcdef',
            instructions: '任务视角',
                modelKey: null,
            reasoningEffort: null,
            createdAt: 0,
            updatedAt: 0,
        });
        const instanceId = store.ensureBot('task', 'task-demo');
        expect(instanceId).toBe('bot-task-demo');
        if (instanceId === undefined) throw new Error('ensureBot 没建出实例');

        const bots = botIdentitiesOf(store);
        // 老口径仍在：还没迁到实例的库靠 profile 当成员
        expect(bots.map((bot) => bot.id)).toContain('bot-profile-task');
        // 新口径：成员用实例 id，名字 / 颜色 / 人格继承模板
        expect(bots.find((bot) => bot.id === instanceId)).toMatchObject({
            id: instanceId,
            name: '任务助手',
            color: '#abcdef',
            persona: '任务视角',
        });
    });

    /**
     * 名字 = **依附对象的名字**（2026-12-08 修「发言人名字不断切换」）。
     *
     * 现场：任务改过名之后，服务端按任务标题派生出「workflow接续工作」，而前端
     * `store.tsx::botsOf` 用的是 `profile.name` = 「任务树与多会话」—— 同一个 bot
     * 同一时刻两个名字，界面 `AuthorName` 混着用，看起来就是不断切换。
     *
     * 这条测的是服务端这一半（前端那一半在 `pkgs.ts/ui/entity-chat` 的 `botsOf`，
     * 两者现在都调 protocol 的 `derivedBotNameOf`，规则只有一份）。
     */
    it('有依附房间时，名字取房间标题而不是出生模板名（改名后必须跟着变）', () => {
        const store = openStore(':memory:');
        store.upsertBotProfile({
            id: 'bot-profile-title',
            type: 'task',
            name: '出生模板名',
            color: '#abcdef',
            instructions: '',
            modelKey: null,
            reasoningEffort: null,
            createdAt: 0,
            updatedAt: 0,
        });
        const instanceId = store.ensureBot('task', 'task-named');
        if (instanceId === undefined) throw new Error('ensureBot 没建出实例');
        // 房间（= 依附对象）有标题：任务 bot 的名字该是它
        store.saveProject({ id: 'proj:x', name: '项目', workspace: null });
        store.saveTask({
            id: 'task-named',
            title: 'workflow接续工作',
            summary: '',
            body: '',
            projectId: 'proj:x',
            workspace: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });

        const bot = botIdentitiesOf(store).find((item) => item.id === instanceId);
        // 名字跟着**依附对象**走 —— 这正是「任务改名后 bot 也该改名」的判据
        expect(bot?.name).toBe('workflow接续工作');
        // 但出生模板名不该被抹掉（改名任务不影响角色表本身）
        expect(store.listBotProfiles().find((role) => role.id === 'bot-profile-title')?.name).toBe('出生模板名');
    });
});
