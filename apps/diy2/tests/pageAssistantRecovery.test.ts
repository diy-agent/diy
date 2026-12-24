// pageAssistantRecovery.test.ts —— 内置「页面助手」（全局悬浮助手）也进启动恢复清单：
// 标题是出厂名「页面助手」（不是裸 id），recovery.run 能选中并恢复它。
//
// 用户 2026-12-24：「你看下 全局助理是否也能恢复？」
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openStore } from '@diy-agent/entity-runtime';
import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiy2App, type Diy2App } from '../server/app';
import { resolveConfig } from '@diy-agent/diy2-runtime';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: Diy2App;
let server: Server;
let binding: ChannelClientBinding;
let transport: WsTransport;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy2-pa-recovery-'));
    const fixture = openStore(join(home, 'diy2.db'));
    const botId = fixture.ensureBot('assistant', 'page-assistant');
    fixture.setDelivery({
        chatId: 'page-assistant',
        messageId: 'm-1',
        botId,
        state: 'pending',
        text: '帮我读一下当前页面',
    });
    fixture.db.close();

    app = await createDiy2App({
        config: await resolveConfig({ moduleDir, mode: 'development', overrides: { home, resume: 'off' } }),
        webDir: null,
    });
    server = createServer(app.handle);
    server.on('upgrade', (req, socket, head) => {
        app.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有端口');
    transport = new WsTransport(await connectWs(`ws://127.0.0.1:${String(address.port)}/rpc`, { timeoutMs: 2_000 }));
    binding = new ChannelClientBinding(transport);
});

afterEach(async () => {
    transport.close();
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
});

interface RecoveryList {
    bootAt?: number;
    chats: Array<{ id: string; title: string; messages: number }>;
}

describe('页面助手也进启动恢复清单', () => {
    it('recovery.list 列出 page-assistant，标题是「页面助手」而不是裸 id', async () => {
        const list = await binding.invoke<unknown, RecoveryList>('diy2.recovery.list', { input: {} });
        const row = list.chats.find((chat) => chat.id === 'page-assistant');
        expect(row).toBeDefined();
        expect(row?.messages).toBe(1);
        expect(row?.title).toBe('页面助手');
    });

    it('recovery.run 接受 page-assistant（懒建 actor 后恢复）', async () => {
        const result = await binding.invoke<unknown, { chats: string[] }>('diy2.recovery.run', {
            input: { chats: ['page-assistant'] },
        });
        expect(result.chats).toEqual(['page-assistant']);
    });
});
