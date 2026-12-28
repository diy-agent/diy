// tests/local-guard.test.ts —— 本机服务访问校验（批 13 / u48）的接线验证：
//
// 纯判据单测在 pkgs.ts/app/diy-runtime/tests/local-guard.test.ts；这里起一个真 app，
// 验 HTTP / WS / /api/open-directory 三个入口真的接上了那层闸：
//   · 非本机 Host 或跨站 Origin → 403（不进入处理器 / 不进入 WS 握手）；
//   · 本机同源 → 正常放行，并带安全响应头；
//   · /api/open-directory 只许打开数据根 / 项目目录内的路径（越界 403，不真起文件管理器）。

import { createServer, request, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { resolveConfig } from '@diy-agent/diy-runtime';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createDiyApp, type DiyApp } from '../server/app';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: DiyApp;
let server: Server;
let port = 0;
let base = '';
let prevModelEnv: { home: string | undefined; config: string | undefined } | undefined;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-local-guard-'));
    const config = await resolveConfig({ moduleDir, mode: 'development', overrides: { home } });
    prevModelEnv = { home: process.env['DIY_HOME'], config: process.env['DIY_MODEL_CONFIG'] };
    process.env['DIY_HOME'] = home;
    process.env['DIY_MODEL_CONFIG'] = config.modelConfigPath;
    app = await createDiyApp({ config, webDir: null });
    server = createServer(app.handle);
    server.on('upgrade', (req, socket, head) => {
        app.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('没有端口');
    port = address.port;
    base = `http://127.0.0.1:${String(port)}`;
});

afterEach(async () => {
    app.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevModelEnv !== undefined) {
        if (prevModelEnv.home === undefined) delete process.env['DIY_HOME'];
        else process.env['DIY_HOME'] = prevModelEnv.home;
        if (prevModelEnv.config === undefined) delete process.env['DIY_MODEL_CONFIG'];
        else process.env['DIY_MODEL_CONFIG'] = prevModelEnv.config;
        prevModelEnv = undefined;
    }
    rmSync(home, { recursive: true, force: true });
});

/** 用 node:http 发一条请求（可伪造 Host / Origin，fetch 不允许改 Host） */
function rawRequest(
    options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
    return new Promise((resolve, reject) => {
        const req = request(
            {
                host: '127.0.0.1',
                port,
                method: options.method ?? 'GET',
                path: options.path,
                headers: options.headers ?? {},
            },
            (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => {
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf8'),
                    });
                });
            },
        );
        req.on('error', reject);
        if (options.body !== undefined) req.write(options.body);
        req.end();
    });
}

describe('HTTP 入口：Host / Origin 白名单 + 安全响应头（批 13 / u48）', () => {
    it('本机 Host 同源 → 200，并带 nosniff / X-Frame-Options / CSP', async () => {
        const res = await rawRequest({ path: '/api/info', headers: { Host: `127.0.0.1:${String(port)}` } });
        expect(res.status).toBe(200);
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['x-frame-options']).toBe('DENY');
        expect(String(res.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    });

    it('非本机 Host（DNS rebinding / 局域网地址）或非本机端口 → 403', async () => {
        const evilHost = await rawRequest({ path: '/api/info', headers: { Host: 'evil.com' } });
        expect(evilHost.status).toBe(403);
        expect(evilHost.body).toContain('禁止访问');
        const lanHost = await rawRequest({ path: '/api/info', headers: { Host: `192.168.1.10:${String(port)}` } });
        expect(lanHost.status).toBe(403);
        const wrongPort = await rawRequest({ path: '/api/info', headers: { Host: '127.0.0.1:5193' } });
        expect(wrongPort.status).toBe(403);
    });

    it('跨站 Origin → 403；同源 Origin 与无 Origin（CLI / Node fetch）→ 放行', async () => {
        const evilOrigin = await rawRequest({
            path: '/api/info',
            headers: { Host: `127.0.0.1:${String(port)}`, Origin: 'http://evil.com' },
        });
        expect(evilOrigin.status).toBe(403);
        const sameOrigin = await rawRequest({
            path: '/api/info',
            headers: { Host: `127.0.0.1:${String(port)}`, Origin: base },
        });
        expect(sameOrigin.status).toBe(200);
        const noOrigin = await rawRequest({ path: '/api/info', headers: { Host: `127.0.0.1:${String(port)}` } });
        expect(noOrigin.status).toBe(200);
    });
});

describe('WS /rpc：与 HTTP 同一判据（批 13 / u48）', () => {
    it('跨站 Origin 的 upgrade → 403 原文并关连接；本机同源可正常连接', async () => {
        const rejected = await rawRequest({
            path: '/rpc',
            headers: {
                Host: `127.0.0.1:${String(port)}`,
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Version': '13',
                'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
                Origin: 'http://evil.com',
            },
        });
        expect(rejected.status).toBe(403);
        expect(rejected.body).toContain('禁止访问');

        const transport = new WsTransport(
            await connectWs(`ws://127.0.0.1:${String(port)}/rpc`, { timeoutMs: 2_000 }),
        );
        const binding = new ChannelClientBinding(transport);
        try {
            const chats = await binding.invoke<unknown, Array<{ id: string }>>('diy.chat.list', { input: {} });
            expect(Array.isArray(chats)).toBe(true);
        } finally {
            transport.close();
        }
    });
});

describe('/api/open-directory：只许打开数据根 / 项目目录内的路径（批 13 / u48）', () => {
    const post = (path: string): Promise<{ status: number; body: string }> =>
        rawRequest({
            method: 'POST',
            path: '/api/open-directory',
            headers: {
                Host: `127.0.0.1:${String(port)}`,
                'content-type': 'application/json',
                Origin: base,
            },
            body: JSON.stringify({ path }),
        });

    it('根外路径（/etc、数据根的兄弟目录、.. 越界）→ 403', async () => {
        for (const target of ['/etc/hosts', join(home, '..', 'definitely-outside'), `${home}/../../etc`]) {
            const res = await post(target);
            expect(res.status).toBe(403);
            expect(res.body).toContain('只允许打开数据根或项目目录内的路径');
        }
    });

    it('数据根内路径过闸（不存在的路径由 openDirectoryOf 报 400，不真打开）', async () => {
        const res = await post(join(home, 'no-such-dir', 'SKILL.md'));
        expect(res.status).toBe(400);
        expect(res.body).toContain('路径不存在或读不了');
    });

    it('项目目录（含 ~/ 形态）算允许根；不存在的路径过闸报 400 而不是 403', async () => {
        const transport = new WsTransport(
            await connectWs(`ws://127.0.0.1:${String(port)}/rpc`, { timeoutMs: 2_000 }),
        );
        const binding = new ChannelClientBinding(transport);
        const tildeDir = `~/diy-local-guard-test-${String(Date.now())}`;
        try {
            await binding.invoke('diy.projects.create', {
                input: { name: '范围闸项目', dir: tildeDir },
            });
        } finally {
            transport.close();
        }
        // ~ 展开后是家目录下的那个路径：过闸 → openDirectoryOf 报不存在（400），不是 403
        const insideProject = await post(join(homedir(), tildeDir.slice(2), 'SKILL.md'));
        expect(insideProject.status).toBe(400);
        expect(insideProject.body).toContain('路径不存在或读不了');
        // 同级的兄弟目录不在项目目录内 → 403
        const outsideProject = await post(join(homedir(), `${tildeDir.slice(2)}-other`, 'SKILL.md'));
        expect(outsideProject.status).toBe(403);
    });
});
