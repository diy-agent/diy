// page-assistant.test.ts —— 内置「页面助手」房间：**懒建**（不进启动期房间集）+ 不进会话侧栏。
//
// 批 12 / u24：启动不种，第一次真用到（chat.sessions / send / history…）才 ensureBot。
// 批 26：chat.list 也投影它（带 running / broken / unread / pendingAsks / hasDraft）——
// 全局助手头像要显示与任务图标一致的状态；不进侧栏由客户端 store 按 type==='assistant' 过滤。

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
    it('启动不种；第一次用到才落 bot 行；chat.list 投影它（type=assistant，客户端过滤不进侧栏）', async () => {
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

            // chat.list 投影它（头头像状态要用），但 type=assistant → 侧栏不列（store 过滤）
            const listed = await binding.invoke<unknown, Array<{ id: string; type: string }>>('diy2.chat.list', {
                input: {},
            });
            expect(listed.map((chat) => chat.id)).toEqual(['page-assistant']);
            expect(listed[0]?.type).toBe('assistant');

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
