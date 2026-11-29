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
            primary: true,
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
});
