// tests/bot-identities.test.ts —— 房间身份表（2026-12-09 重写：只剩 `bots` 一层）。
//
// 历史（2026-11-29）：028 之后房间成员换成 `bot-<领域>`，但 server 的身份表仍只给 profile，
// `BotRuntime.members()` 全部落空 → 发消息报 `room has no bot`。那时靠「实例 + 出生模板」两层修好。
//
// 现在出生模板（`bot_profiles`）已经删掉，判据换成三条：
//   ① `bots` 行直接给身份（颜色 / 人格 / 模型都在行上）
//   ② 名字**现算不存**：任务 / 项目 bot 取依附对象的名字
//   ③ 没有可依附对象时（阶段 bot）退成 `bot` —— 用户 2026-12-09：「名字在本 room 统一为 bot」

import { openStore } from '@diy-agent/entity-runtime';

import { describe, expect, it } from 'vitest';

import { botIdentitiesOf } from '../server/bot-identities';

describe('房间身份表', () => {
    it('bots 行直接给身份；新建时用该类型的出厂值', () => {
        const store = openStore(':memory:');
        const instanceId = store.ensureBot('task', 'task-demo');

        // u238：bot id **就是**领域 id（以前是 `bot-<领域>`）
        expect(instanceId).toBe('task-demo');
        const bot = botIdentitiesOf(store).find((item) => item.id === instanceId);
        expect(bot).toBeDefined();
        // task 的出厂值（`bot-defaults.ts`）：颜色 #a3e635 + 一句任务视角
        expect(bot?.color).toBe('#a3e635');
        expect(bot?.persona).toContain('任务视角');
    });

    it('名字从依附对象来：任务 bot 叫任务名，项目 bot 叫项目名', () => {
        const store = openStore(':memory:');
        store.saveProject({ id: 'proj:1', name: '项目', workspace: '/tmp' });
        store.saveRoom({
            id: 'task-demo',
            type: 'task',
            data: { title: '把机器人配置删掉', status: 'open', projectId: 'proj:1' },
            members: [],
        });
        const botId = store.ensureBot('task', 'task-demo');
        expect(botIdentitiesOf(store).find((item) => item.id === botId)?.name).toBe('把机器人配置删掉');
    });

    it('认不出依附对象时退成 bot（阶段 bot 的 domainId 不是房间）', () => {
        const store = openStore(':memory:');
        const stageBot = store.ensureBot('flow-stage', 'fl-abc:dev');
        const bot = botIdentitiesOf(store).find((item) => item.id === stageBot);
        expect(bot?.name).toBe('bot');
    });

    it('模型直接取 bots 行上的值（没有模板可继承）', () => {
        const store = openStore(':memory:');
        const botId = store.ensureBot('task', 'task-demo');
        store.setBotModel(botId, 'vendor@acct/model-x');
        expect(botIdentitiesOf(store).find((item) => item.id === botId)?.modelKey).toBe('vendor@acct/model-x');
    });
});
