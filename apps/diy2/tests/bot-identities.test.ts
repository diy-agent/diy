// tests/bot-identities.test.ts —— 房间身份表（2026-12-09 重写：只剩 `bots` 一层）。
//
// 历史（2026-11-29）：028 之后房间成员换成 `bot-<领域>`，但 server 的身份表仍只给 profile，
// `BotRuntime.members()` 全部落空 → 发消息报 `chat has no bot`。那时靠「实例 + 出生模板」两层修好。
//
// 现在出生模板（`bot_profiles`）已经删掉，判据换成三条：
//   ① `bots` 行直接给身份（颜色 / 人格 / 模型都在行上）
//   ② 名字**现算不存**：任务 / 项目 bot 取依附对象的名字
//   ③ 没有可依附对象时（阶段 bot）退成 `bot` —— 用户 2026-12-09：「名字在本 chat 统一为 bot」

import { openStore } from '@diy-agent/entity-runtime';

import { describe, expect, it } from 'vitest';

import { botIdentitiesOf } from '../server/bot-identities';

describe('房间身份表', () => {
    it('bots 行直接给身份；新建时用该类型的出厂值', async () => {
        const store = openStore(':memory:');
        const instanceId = store.ensureBot('task', 'task-demo');

        // 2026-12-16（#11）：bot id 与领域 id 脱钩 —— 新 bot 拿自己的 UUIDv7
        expect(instanceId).not.toBe('task-demo');
        expect(store.listBots().find((row) => row.id === instanceId)?.domainId).toBe('task-demo');
        const bot = (await botIdentitiesOf(store)).find((item) => item.id === instanceId);
        expect(bot).toBeDefined();
        // task 的出厂值（`bot-defaults.ts`）：颜色 #a3e635 + 一句任务视角
        expect(bot?.color).toBe('#a3e635');
        expect(bot?.persona).toContain('任务视角');
    });

    it('名字从依附对象来：任务 bot 叫任务名，项目 bot 叫项目名', async () => {
        const store = openStore(':memory:');
        store.saveProject({ id: 'proj:1', name: '项目', dir: '/tmp' });
        store.saveChat({
            id: 'task-demo',
            type: 'task',
            data: { title: '把机器人配置删掉', status: 'open', projectId: 'proj:1' },
            botId: '',
        });
        const botId = store.ensureBot('task', 'task-demo');
        expect((await botIdentitiesOf(store)).find((item) => item.id === botId)?.name).toBe('把机器人配置删掉');
    });

    it('认不出依附对象时退成 bot（domainId 不是房间 id）', async () => {
        const store = openStore(':memory:');
        const botId = store.ensureBot('plugin', 'plugin:x:1');
        const bot = (await botIdentitiesOf(store)).find((item) => item.id === botId);
        expect(bot?.name).toBe('bot');
    });

    it('全局助手（没有 domainId）用出厂简称「助手」，不是 bot', async () => {
        const bot = (await botIdentitiesOf({
            listChats: () => [],
            listBots: () => [{ id: 'bot-global', domainType: 'global' }],
        })).find((item) => item.id === 'bot-global');
        expect(bot?.name).toBe('助手');
    });

    it('模型直接取 bots 行上的值（没有模板可继承）', async () => {
        const store = openStore(':memory:');
        const botId = store.ensureBot('task', 'task-demo');
        store.setBotModel(botId, 'vendor@acct/model-x');
        expect((await botIdentitiesOf(store)).find((item) => item.id === botId)?.modelKey).toBe('vendor@acct/model-x');
    });
});
