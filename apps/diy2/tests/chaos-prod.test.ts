// tests/chaos-prod.test.ts —— 混沌故障注入在**生产入口同一套装配**（不传 devChaos/contextChaos）也可用。
//
// 2026-12-21 用户：混沌测试悬浮框 / 面板 prod 也可用，不再按环境门控。
// 锁两件事：① `createDiy2App` 缺省就装配了注入器（RPC `diy2.dev.*` 不报「没有故障注入」）；
// ② 「失控」类注入（我们自己的 bug 导致的破坏）在生产装配下也能施加。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    home = mkdtempSync(join(tmpdir(), 'diy2-chaos-prod-'));
    const config = await resolveConfig({ moduleDir, mode: 'production', overrides: { home } });
    // 与生产入口一致：不传 devChaos / contextChaos / decorateFetch
    app = await createDiy2App({ config, webDir: null });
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

describe('混沌注入：prod 装配也可用', () => {
    it('diy2.dev.presets 可用且含「失控」类注入；apply 后 enabled 为真', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const listed = await binding.invoke<unknown, { presets: Array<{ id: string }> }>('diy2.dev.presets', {
                input: {},
            });
            expect(listed.presets.map((p) => p.id)).toContain('ctx-undetected-break');

            const applied = await binding.invoke<unknown, { state: { enabled: boolean }; rejected: string[] }>(
                'diy2.dev.apply',
                { input: { faults: ['ctx:undetected-break'] } },
            );
            expect(applied.rejected).toEqual([]);
            expect(applied.state.enabled).toBe(true);

            await binding.invoke('diy2.dev.off', { input: {} });
        } finally {
            await transport.close();
        }
    });
});
