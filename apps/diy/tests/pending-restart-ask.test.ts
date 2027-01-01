// pending-restart-ask.test.ts —— 「合入后待重启」ask 走同一套 ask + 升级机制（Work #331 u2 / D1+D3）。
//
// 判据：`chat.pendingRestart` 在指定房间落一张 pending ask（题干带 commit、选项「我去重启 / 稍后再说」），
// 它就是普通 pending ask —— 同一张卡、同一套 `chat_asks.state='pending'` 升级扫描。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { openStore } from '@diy-agent/entity-runtime';
import { seedSampleChats } from '@diy-agent/diy-maintenance';
import { resolveConfig } from '@diy-agent/diy-runtime';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiyApp, type DiyApp } from '../server/app';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: DiyApp;
let server: Server;
let rpcUrl = '';

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-restart-ask-'));
    const fixture = openStore(join(home, 'diy.db'));
    seedSampleChats(fixture);
    fixture.db.close();
    const config = await resolveConfig({ moduleDir, mode: 'development', overrides: { home } });
    app = await createDiyApp({ config, webDir: null });
    server = createServer(app.handle);
    server.on('upgrade', (req, socket, head) => app.handleUpgrade(req, socket, head));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有端口');
    rpcUrl = `ws://127.0.0.1:${address.port}/rpc`;
});

afterEach(async () => {
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
});

describe('chat.pendingRestart：待重启 ask 走同一套 ask + 升级', () => {
    it('发一张 pending ask（题干带 commit / 选项 restart·later），asks.list 看得到', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<
                { input: { id: string; commit: string; note: string } },
                { ok: boolean; askId: string }
            >('diy.chat.pendingRestart', {
                input: { id: 'proj:diy', commit: 'abc1234', note: 'PR #1427' },
            });
            expect(created.ok).toBe(true);
            expect(created.askId).not.toBe('');

            const listed = await binding.invoke<
                { input: { id: string } },
                { asks: Array<{ askId: string; questions: Array<Record<string, unknown>>; note?: string }> }
            >('diy.asks.list', { input: { id: 'proj:diy' } });
            const ask = listed.asks.find((item) => item.askId === created.askId);
            expect(ask).toBeDefined();
            const question = ask!.questions[0]!;
            expect(String(question['question'])).toContain('abc1234');
            expect((question['options'] as Array<{ value: string }>).map((option) => option.value)).toEqual([
                'restart',
                'later',
            ]);
            expect(ask!.note).toContain('PR #1427');
        } finally {
            transport.close();
        }
    });
});
