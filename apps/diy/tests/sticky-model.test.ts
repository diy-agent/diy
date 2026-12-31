// tests/sticky-model.test.ts —— 会话模型粘性（2026-12-15 用户裁）。
//
// 口径：
//   · 新会话（新建任务 / 项目）把**创建那一刻的缺省模型**抄进自己那一行；
//   · 之后改缺省模型（`model.yaml` 的 `defaultModel`）不影响已有会话；
//   · 老会话（升级前 `bots.model_key IS NULL`）启动时一次性补写当时的缺省；
//   · 只改 effort 的 `chat.setModel`（不传 modelKey）不能把模型清掉。
//
// 走真 socket（与 models.test.ts 同一套脚手架）：`chat.setModel` 的「不传 = 不动」是
// 协议边界上的事（zod 层 optional + server 层 undefined 判别），单测 store 测不到。

import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { openStore } from '@diy-agent/entity-runtime';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiyApp, type DiyApp } from '../server/app';
import { resolveConfig } from '@diy-agent/diy-runtime';

const moduleDir = join(import.meta.dirname, '..');

const MODEL_YAML = `defaultModel: main@acme/fast
customProviders:
  acme:
    accounts:
      - type: apiKey
        name: main
        data:
          value: sk-acme-SECRET-1234
      - type: apiKey
        name: spare
        data:
          value: sk-acme-SECRET-5678
`;

const PROVIDERS_CUSTOM_JSON = JSON.stringify({
    acme: {
        id: 'acme',
        npm: '@ai-sdk/openai-compatible',
        api: 'https://acme.example/v1',
        models: {
            fast: { id: 'fast', name: 'Acme Fast' },
            slow: { id: 'slow', name: 'Acme Slow' },
        },
    },
});

/** 老会话：升级前建的 bot，`model_key` 是 NULL（`ensureBot` 不写模型） */
const OLD_PROJECT = 'proj:old-sticky';

interface BotView {
    id: string;
    modelKey?: string;
}

let home = '';
let app: DiyApp;
let server: Server;
let transport: WsTransport;
let binding: ChannelClientBinding;
let previousModelConfig: string | undefined;
/** 老项目那行 bot 的真 id（#11 起 bot id 与领域 id 脱钩） */
let oldBotId = '';

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-sticky-model-'));
    mkdirSync(join(home, 'model', 'sources'), { recursive: true });
    writeFileSync(join(home, 'model', 'config.yaml'), MODEL_YAML);
    writeFileSync(join(home, 'model', 'sources', 'custom.json'), PROVIDERS_CUSTOM_JSON);
    previousModelConfig = process.env['DIY_MODEL_CONFIG'];
    process.env['DIY_MODEL_CONFIG'] = join(home, 'model', 'config.yaml');

    // 先造一个「升级前的老库」：一个项目 + bot，模型列为空（project bot 必须绑目录，迁移 156）
    const seed = openStore(join(home, 'diy.db'));
    seed.saveChat({ id: OLD_PROJECT, type: 'project', data: { name: '老项目', dir: '/tmp/old-sticky' }, botId: '' });
    oldBotId = seed.ensureBot('project', OLD_PROJECT);
    seed.db.close();

    app = await createDiyApp({
        config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home } }),
        webDir: null,
    });
    server = createServer(app.handle);
    server.on('upgrade', (req, socket, head) => {
        app.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有端口');
    transport = new WsTransport(await connectWs(`ws://127.0.0.1:${address.port}/rpc`, { timeoutMs: 2_000 }));
    binding = new ChannelClientBinding(transport);
});

afterEach(async () => {
    transport.close();
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previousModelConfig === undefined) delete process.env['DIY_MODEL_CONFIG'];
    else process.env['DIY_MODEL_CONFIG'] = previousModelConfig;
    rmSync(home, { recursive: true, force: true });
});

function call<T>(method: string, input: unknown = {}): Promise<T> {
    return binding.invoke<unknown, T>(`diy.${method}`, { input });
}

async function modelOfBot(botId: string): Promise<string> {
    const bots = await call<BotView[]>('chat.bots');
    return bots.find((bot) => bot.id === botId)?.modelKey ?? '';
}

describe('会话模型粘性', () => {
    it('老会话（model_key 为空）启动时补写当时的缺省模型', async () => {
        expect(await modelOfBot(oldBotId)).toBe('main@acme/fast');
    });

    it('改缺省模型不影响老会话；新会话才用新的缺省', async () => {
        await call('models.saveDefaultModel', { modelKey: 'spare@acme/slow' });

        // 老会话保持原样
        expect(await modelOfBot(oldBotId)).toBe('main@acme/fast');

        // 新会话 = 此刻的缺省
        const created = await call<{ id: string; botId: string }>('projects.create', {
            name: '新项目',
            dir: '/tmp/sticky-new',
        });
        expect(await modelOfBot(created.botId)).toBe('spare@acme/slow');
    });

    it('新任务（批 11 / u43：Work 没有自己的 bot）：owner=dir bot 拿着缺省模型，Work.modelKey 留空（继承）', async () => {
        const work = await call<{ id: string; ownerBotId?: string | null; modelKey?: string | null }>('works.create', {
            projectId: OLD_PROJECT,
            title: '新任务',
            workItems: [{ workitem: '做新任务', priority: 'P2' }],
        });
        expect(work.modelKey ?? null).toBeNull();
        expect(work.ownerBotId).toBe(oldBotId);
        expect(await modelOfBot(String(work.ownerBotId))).toBe('main@acme/fast');
    });

    it('只改 effort（不传 modelKey）不会把会话模型清掉', async () => {
        await call('chat.setModel', { botId: oldBotId, reasoningEffort: 'high' });
        expect(await modelOfBot(oldBotId)).toBe('main@acme/fast');
    });

    it('显式改模型照常生效（改的是这一个会话自己）', async () => {
        await call('chat.setModel', { botId: oldBotId, modelKey: 'spare@acme/slow' });
        expect(await modelOfBot(oldBotId)).toBe('spare@acme/slow');
        // 别处不受影响
        const created = await call<{ id: string; botId: string }>('projects.create', {
            name: '另一项目',
            dir: '/tmp/sticky-other',
        });
        expect(await modelOfBot(created.botId)).toBe('main@acme/fast');
    });
});
