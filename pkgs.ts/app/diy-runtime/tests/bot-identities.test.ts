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

import { botIdentitiesOf } from '../src/bot-identities';

describe('房间身份表', () => {
    it('bots 行直接给身份；新建时用该类型的出厂值', async () => {
        const store = openStore(':memory:');
        store.saveProject({ id: 'proj:demo', name: 'demo', dir: '/tmp/demo' });
        const instanceId = store.ensureBot('project', 'proj:demo');

        // 2026-12-16（#11）：bot id 与领域 id 脱钩 —— 新 bot 拿自己的 UUIDv7
        expect(instanceId).not.toBe('proj:demo');
        expect(store.listBots().find((row) => row.id === instanceId)?.domainId).toBe('proj:demo');
        const bot = (await botIdentitiesOf(store)).find((item) => item.id === instanceId);
        expect(bot).toBeDefined();
        // project 的出厂值（`bot-defaults.ts`）：颜色 #7cc4ff + 一句工程视角
        expect(bot?.color).toBe('#7cc4ff');
        expect(bot?.persona).toContain('工程视角');
    });

    it('名字从依附对象来：project bot 叫项目名', async () => {
        const store = openStore(':memory:');
        store.saveProject({ id: 'proj:1', name: '项目', dir: '/tmp' });
        const botId = store.ensureBot('project', 'proj:1');
        expect((await botIdentitiesOf(store)).find((item) => item.id === botId)?.name).toBe('项目');
    });

    it('worker bot 没有租约时退回出厂简称 worker（不再叫 bot）', async () => {
        const store = openStore(':memory:');
        const botId = store.ensureBot('worker', 'worker:x:1');
        const bot = (await botIdentitiesOf(store)).find((item) => item.id === botId);
        expect(bot?.name).toBe('worker');
    });

    it('worker bot 的名字是 #<Work 编号>（按租约找它领的 Work；没有租约仍退回 worker）', async () => {
        const bots = (await botIdentitiesOf({
            listChats: () => [],
            listBots: () => [
                { id: 'bot-w', domainType: 'worker', domainId: 'session-w' },
                { id: 'bot-w2', domainType: 'worker', domainId: 'session-w2' },
            ],
            listWorkerLeases: () => [{ workerBotId: 'bot-w', workId: 'work-1' }],
            listWorks: () => [{ id: 'work-1', number: 247 }],
        })).filter((item) => item.id.startsWith('bot-w'));
        expect(bots.find((item) => item.id === 'bot-w')?.name).toBe('#247');
        expect(bots.find((item) => item.id === 'bot-w2')?.name).toBe('worker');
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
        store.saveProject({ id: 'proj:demo', name: 'demo', dir: '/tmp/demo' });
        const botId = store.ensureBot('project', 'proj:demo');
        store.setBotModel(botId, 'vendor@acct/model-x');
        expect((await botIdentitiesOf(store)).find((item) => item.id === botId)?.modelKey).toBe('vendor@acct/model-x');
    });
});
