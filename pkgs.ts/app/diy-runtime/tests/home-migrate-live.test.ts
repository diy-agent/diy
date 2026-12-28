// home-migrate-live.test.ts —— 真实网络 + 真实杀进程的端到端：旧实例端口自报 → 自动杀 → 自动迁移。
//
// 不写 app.port、不写注册表：只靠有界端口扫描 + `/api/info` 自报 home 发现活实例（u57）。

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { autoSettleHomeMigration } from '../src/home-migrate';
import { fetchInfo } from '../src/probe';
import { isPidAlive } from '../src/registry';

const dirs: string[] = [];
const children: Array<ReturnType<typeof spawn>> = [];
afterEach(() => {
    for (const child of children.splice(0)) {
        try {
            child.kill('SIGKILL');
        } catch {
            /* 已退出 */
        }
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
    return await new Promise((resolve, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const address = server.address();
            const port = typeof address === 'object' && address !== null ? address.port : 0;
            server.close(() => resolve(port));
        });
    });
}

/** 起一个只会答 /api/info 的假 diy 实例（独立进程：要能被真杀掉） */
async function startFakeInstance(home: string, port: number): Promise<ReturnType<typeof spawn>> {
    const script = [
        "const http = require('node:http');",
        "const port = Number(process.argv[1]);",
        'const home = process.argv[2];',
        'const server = http.createServer((req, res) => {',
        "  if (req.url === '/api/info') {",
        "    res.writeHead(200, { 'content-type': 'application/json' });",
        "    res.end(JSON.stringify({ app: 'diy', pid: process.pid, port, home, env: 'production', variant: 'prod', launch: 'prod', name: null, tools: 'shell' }));",
        '    return;',
        '  }',
        '  res.writeHead(404); res.end();',
        '});',
        "server.listen(port, '127.0.0.1');",
    ].join('\n');
    const child = spawn(process.execPath, ['-e', script, String(port), home], { stdio: 'ignore' });
    children.push(child);
    const startedAt = Date.now();
    for (;;) {
        try {
            const info = await fetchInfo(port, 200);
            if (info.pid === child.pid) return child;
        } catch {
            /* 还没起来 */
        }
        if (Date.now() - startedAt > 5000) throw new Error('假实例没起来');
        await new Promise((done) => setTimeout(done, 50));
    }
}

describe('autoSettleHomeMigration（真实端口探测 + 真杀进程）', () => {
    it('旧实例没写 app.port 也能扫到 → 杀掉 → 迁移完成', async () => {
        const root = mkdtempSync(join(tmpdir(), 'diy-home-live-'));
        dirs.push(root);
        const target = join(root, '.diy');
        const legacy = join(root, '.diy2');
        const port = await freePort();
        // 造旧数据根（没有 app.port 文件）
        mkdirSync(legacy, { recursive: true });
        writeFileSync(join(legacy, 'diy2.db'), 'legacy-db');
        const child = await startFakeInstance(legacy, port);

        const out = await autoSettleHomeMigration({
            home: target,
            target,
            legacy,
            // 只扫这一个端口（测试不扫 1000 个端口）；记录线索关掉 → 证明靠实时探测
            scan: { range: { from: port, to: port }, portFiles: false, timeoutMs: 800 },
            retryDelayMs: 50,
        });
        expect(out.kind).toBe('migrated');
        expect(out.notes.join('\n')).toContain(String(child.pid));
        expect(existsSync(join(target, 'diy.db'))).toBe(true);
        expect(existsSync(legacy)).toBe(false);
        // 旧进程真死了（pid 不再存活）
        expect(isPidAlive(child.pid ?? 0)).toBe(false);
    });
});
