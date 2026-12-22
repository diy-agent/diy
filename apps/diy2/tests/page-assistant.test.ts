// page-assistant.test.ts —— 内置「页面助手」房间：**懒建**（不进启动期房间集）+ 不进会话侧栏。
//
// 批 12 / u24 的实现一开始在启动装配里建 bot + saveChat，撞了两条既有回归网：
//   · seed-boot：空数据根启动后必须零房间零 bot；
//   · boot-lazy：侧栏 chat.list 必须等于库里的房间全集。
// 现在改成：启动不种，第一次真用到（chat.sessions / send / history…）才 ensureBot；
// 房间由 type=assistant 的 bot 行出现在 listChats，chat.list 过滤掉它。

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
let rpcUrl = '';

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy2-page-assistant-'));
    app = await createDiy2App({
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
    rpcUrl = `ws://127.0.0.1:${String(address.port)}/rpc`;
});

afterEach(async () => {
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
});

describe('内置页面助手房间', () => {
    it('启动不种；第一次用到才落 bot 行；侧栏 chat.list 不列它', async () => {
        // 启动后：库里没有任何房间 / bot（seed-boot 回归网同一判据）
        const fresh = openStore(join(home, 'diy2.db'));
        try {
            expect(fresh.listChats()).toEqual([]);
            expect(fresh.listBots()).toEqual([]);
        } finally {
            fresh.db.close();
        }

        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            // 触发懒建：chat.sessions → requireBot(page-assistant) → ensureBot
            await binding.invoke<unknown, { sessions: unknown[] }>('diy2.chat.sessions', {
                input: { id: 'page-assistant' },
            });

            // chat.list（侧栏）不列内置页面助手
            const listed = await binding.invoke<unknown, Array<{ id: string }>>('diy2.chat.list', { input: {} });
            expect(listed.map((chat) => chat.id)).toEqual([]);

            // 库里已有 bot 行 + listChats 认得它；身份名取出厂简称
            const db = openStore(join(home, 'diy2.db'));
            try {
                const bot = db.listBots().find((row) => row.domainId === 'page-assistant');
                expect(bot?.domainType).toBe('assistant');
                expect(db.listChats().map((chat) => chat.id)).toContain('page-assistant');
            } finally {
                db.db.close();
            }
        } finally {
            transport.close();
        }
    });
});
