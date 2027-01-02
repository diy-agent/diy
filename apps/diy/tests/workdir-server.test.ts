// workdir-server.test.ts —— 工作目录（taskDir）RPC + 上下文文本（Work #352 u8）。
//
// 钉：
//   · works.workDir：列工作目录顶层（kind/size/count）+ brief.md 全文 + 路径；目录不存在 → exists:false；
//   · works.text：模型读到的 vars.works 条目同一份投影 —— 带 workDir + brief 摘要 + files 小清单。

import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
let prevModelEnv: { home: string | undefined; config: string | undefined } | undefined;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-workdir-'));
    const fixture = openStore(join(home, 'diy.db'));
    seedSampleChats(fixture);
    fixture.db.close();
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
    rpcUrl = `ws://127.0.0.1:${address.port}/rpc`;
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

interface WorkDirAnswer {
    workDir?: string;
    exists: boolean;
    brief?: string;
    entries: Array<{ name: string; kind: 'file' | 'dir'; size?: number; count?: number }>;
}

describe('works.workDir / works.text：工作目录（taskDir）= 白板 / 数据交换', () => {
    it('目录不存在 → exists:false；建 brief.md / notes/ 后列出条目 + brief 全文', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string; taskDir?: string }>('diy.works.create', {
                input: {
                    title: '带工作目录的 Work',
                    projectId: 'proj:diy',
                    workItems: [{ workitem: '做这件事', priority: 'P2' }],
                },
            });
            const workDir = created.taskDir ?? '';
            expect(workDir.startsWith(join(home, 'tasks'))).toBe(true);

            const before = await binding.invoke<unknown, WorkDirAnswer>('diy.works.workDir', {
                input: { id: created.id },
            });
            expect(before.workDir).toBe(workDir);
            expect(before.exists).toBe(false);
            expect(before.entries).toEqual([]);

            mkdirSync(join(workDir, 'notes'), { recursive: true });
            writeFileSync(join(workDir, 'brief.md'), '工作定义：先读我\n', 'utf8');
            writeFileSync(join(workDir, 'notes', 'a.md'), '白板一条', 'utf8');

            const after = await binding.invoke<unknown, WorkDirAnswer>('diy.works.workDir', {
                input: { id: created.id },
            });
            expect(after.exists).toBe(true);
            expect(after.brief).toBe('工作定义：先读我\n');
            expect(after.entries.map((entry) => entry.name)).toEqual(['brief.md', 'notes']);
            expect(after.entries.find((entry) => entry.name === 'notes')).toMatchObject({
                kind: 'dir',
                count: 1,
            });
        } finally {
            transport.close();
        }
    });

    it('works.workDirFile（Work #354 u5）：读文本文件内容；越界 / 缺失 / 二进制 / 过大不预览', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string; taskDir?: string }>('diy.works.create', {
                input: {
                    title: '看工作目录里的文件',
                    projectId: 'proj:diy',
                    workItems: [{ workitem: '做这件事', priority: 'P2' }],
                },
            });
            const workDir = created.taskDir ?? '';
            mkdirSync(join(workDir, 'notes'), { recursive: true });
            writeFileSync(join(workDir, 'brief.md'), '工作定义：先读我\n', 'utf8');
            writeFileSync(join(workDir, 'notes', 'a.md'), '白板一条', 'utf8');
            writeFileSync(join(workDir, 'bin.dat'), Buffer.from([0x61, 0x00, 0x62]));
            writeFileSync(join(workDir, 'big.log'), Buffer.alloc(256 * 1024 + 1, 0x61));

            const text = await binding.invoke<
                unknown,
                { path: string; size: number; kind: string; content?: string }
            >('diy.works.workDirFile', { input: { id: created.id, path: 'brief.md' } });
            expect(text).toEqual({
                path: 'brief.md',
                size: Buffer.byteLength('工作定义：先读我\n', 'utf8'),
                kind: 'text',
                content: '工作定义：先读我\n',
            });
            const nested = await binding.invoke<unknown, { kind: string; content?: string }>(
                'diy.works.workDirFile',
                { input: { id: created.id, path: 'notes/a.md' } },
            );
            expect(nested.kind).toBe('text');
            expect(nested.content).toBe('白板一条');

            const bin = await binding.invoke<unknown, { kind: string; content?: string }>('diy.works.workDirFile', {
                input: { id: created.id, path: 'bin.dat' },
            });
            expect(bin.kind).toBe('binary');
            expect(bin.content).toBeUndefined();

            const big = await binding.invoke<unknown, { kind: string; content?: string }>('diy.works.workDirFile', {
                input: { id: created.id, path: 'big.log' },
            });
            expect(big.kind).toBe('too-large');
            expect(big.content).toBeUndefined();

            await expect(
                binding.invoke('diy.works.workDirFile', { input: { id: created.id, path: '../escape.md' } }),
            ).rejects.toThrow('越界');
            await expect(
                binding.invoke('diy.works.workDirFile', { input: { id: created.id, path: 'nope.md' } }),
            ).rejects.toThrow('文件不存在');
        } finally {
            transport.close();
        }
    });

    it('works.text（模型读到的 vars.works）：带 workDir 路径 + brief 摘要 + 顶层小清单', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const created = await binding.invoke<unknown, { id: string; taskDir?: string }>('diy.works.create', {
                input: {
                    title: '上下文带目录',
                    projectId: 'proj:diy',
                    workItems: [{ workitem: '做这件事', priority: 'P2' }],
                },
            });
            const workDir = created.taskDir ?? '';
            mkdirSync(join(workDir, 'notes'), { recursive: true });
            writeFileSync(join(workDir, 'brief.md'), '工作定义：先读我\n', 'utf8');
            writeFileSync(join(workDir, 'notes', 'a.md'), '白板一条', 'utf8');

            const text = await binding.invoke<unknown, { text: string }>('diy.workItems.text', {
                input: { id: created.id },
            });
            expect(text.text).toContain(workDir);
            expect(text.text).toContain('工作定义：先读我');
            expect(text.text).toContain('notes/ (1)');
        } finally {
            transport.close();
        }
    });
});
