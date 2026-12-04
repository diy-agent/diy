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
});

describe('工作流步骤 bot 的身份（2026-12-02）', () => {
    it('名字 = 节点名，人格 = 这一步的职责（不沿用任务的 persona）', () => {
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
        store.ensureBot('task', 'task-demo');

        const runId = 'wf-demo';
        const steps = [
            { id: 'plan', instruction: '把目标拆成单元', kind: 'plan' as const, scope: 'run' as const },
            { id: 'dev', instruction: '读文档写摘要', kind: 'exec' as const, scope: 'unit' as const },
        ];
        store.ensureWorkflowStepBots({ taskId: 'task-demo', runId, steps });
        store.saveWorkflowRun({
            id: runId,
            taskId: 'task-demo',
            speech: '给三个文档写摘要',
            templateId: 'unit-split',
            steps,
            stepBots: { plan: `bot-${runId}-plan`, dev: `bot-${runId}-dev` },
            cursor: 'plan',
            roomId: 'room-demo',
        });

        const bots = botIdentitiesOf(store);
        const dev = bots.find((bot) => bot.id === `bot-${runId}-dev`);
        // 名字 = 依附对象派生，但**步骤 bot 只取节点名**（2026-12-03 用户裁：带上工作流标题后，
        // 消息作者 / @补全 / 回执全被那串长标题撑满；是哪次运行靠消息上的工作流归属标签区分）。
        // 见 server/bot-identities.ts 的 derivedName()。
        expect(dev?.name).toBe('dev');
        expect(dev?.persona).toContain('dev 步');
        expect(dev?.persona).toContain('读文档写摘要');
        // 任务那个 bot 不受影响（仍叫任务助手）
        expect(bots.find((bot) => bot.id === 'bot-task-demo')?.name).toBe('任务助手');
    });
});
