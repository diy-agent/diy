// task-bot-convergence.test.ts —— 批 11 / u43（task bot 收敛）的 RPC 面：
//
// 钉：新 Work 不建 task bot / 不建聊天房；listChats 不含 task；works.list / update（Work 覆盖列）+
//     lastActivityAt（u81 Work 活动时间）；旧 task 会话已迁为 worker session（不再有 task 房 readOnly 分支）；
//     委派用 owner dir bot 派 worker；2026-12-28 u80 去聚焦：chat.list 无 focusWork、ref:task 不再聚焦。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { openStore } from '@diy-agent/entity-runtime';
import { refLinkOf } from '@diy-agent/protocol';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resolveConfig } from '@diy-agent/diy-runtime';
import { createDiyApp, type DiyApp } from '../server/app';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: DiyApp;
let server: Server;
let rpcUrl = '';
let prevModelEnv: { home: string | undefined; config: string | undefined } | undefined;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-convergence-'));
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

interface WorkRow {
    id: string;
    type?: string;
    title?: string;
    number?: number;
    ownerBotId?: string | null;
    projectId?: string;
    updatedAt?: number;
}

describe('task bot 收敛（批 11 / u43）', () => {
    it('projects.create + tasks.create：新 Work 不建 bot / 房；chat.list 只有项目房；旧 task 房不再可读', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const project = await binding.invoke<unknown, { id: string }>('diy.projects.create', {
                input: { name: '收敛项目', dir: '/tmp/diy-tbc-project' },
            });
            const work = await binding.invoke<unknown, WorkRow>('diy.works.create', {
                input: {
                    projectId: project.id,
                    title: '收敛 Work',
                    workItems: [{ workitem: '做收敛 Work', priority: 'P2' }],
                },
            });
            expect(work.id).toBeTruthy();
            expect(work.ownerBotId).toBeTruthy();
            expect(work).not.toHaveProperty('modelKey');

            // 库里：dir bot = owner；没有新建 task bot；tasks.list 能看到它
            const seed = openStore(join(home, 'diy.db'));
            try {
                const dirBot = seed.listBots().find((bot) => bot.domainId === project.id);
                expect(work.ownerBotId).toBe(dirBot?.id);
                expect(seed.db.prepare("SELECT COUNT(*) AS n FROM agent_bots WHERE type = 'task'").get()).toEqual({
                    n: 0,
                });
                expect(seed.workOf(work.id)?.ownerBotId).toBe(dirBot?.id);
            } finally {
                seed.db.close();
            }

            // chat.list 只有项目房（dir bot 房），不含 task
            const chats = await binding.invoke<unknown, Array<{ id: string; type: string }>>('diy.chat.list', {
                input: {},
            });
            expect(chats.some((chat) => chat.id === work.id)).toBe(false);
            expect(chats.some((chat) => chat.id === project.id && chat.type === 'project')).toBe(true);

            // tasks.list 有这条 Work
            const list = await binding.invoke<unknown, { works: WorkRow[] }>('diy.works.list', { input: {} });
            expect(list.works.map((row) => row.id)).toContain(work.id);
            expect(list.works.find((row) => row.id === work.id)?.ownerBotId).toBe(work.ownerBotId);

            // 旧 task 房只读兼容已删：Work id 不是房间（chat.history 报 bot 不存在），
            // 旧 task 会话由 153 迁成 worker session（workerChatOf 投影，id = 原 task id）。
            await expect(binding.invoke('diy.chat.history', { input: { id: work.id } })).rejects.toThrow(/bot 不存在/);

            // Work 级覆盖三列 2026-12-28 已删（不进 tasks 行）
            expect(work).not.toHaveProperty('instructions');

            // 回归（PR #1332 review）：tasks.update 改内容后 updatedAt 必须推进
            await new Promise((resolve) => setTimeout(resolve, 5));
            const renamed = await binding.invoke<unknown, WorkRow>('diy.works.update', {
                input: { id: work.id, title: '收敛 Work（改名）' },
            });
            expect(renamed.updatedAt).toBeGreaterThan(work.updatedAt ?? 0);
            await new Promise((resolve) => setTimeout(resolve, 5));
            const closedRow = await binding.invoke<unknown, WorkRow>('diy.works.update', {
                input: { id: work.id, status: 'closed' },
            });
            expect(closedRow.updatedAt).toBeGreaterThan(renamed.updatedAt ?? 0);
        } finally {
            transport.close();
        }
    });

    it('去聚焦（u80）+ Work 活动时间（u81）：chat.list 无 focusWork；works.list 的 lastActivityAt 跟着 WorkItem/journal 走', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const project = await binding.invoke<unknown, { id: string }>('diy.projects.create', {
                input: { name: '去聚焦项目', dir: '/tmp/diy-tbc-focus' },
            });
            const work = await binding.invoke<unknown, WorkRow>('diy.works.create', {
                input: {
                    projectId: project.id,
                    title: '活动时间 Work',
                    workItems: [{ workitem: '做活动时间 Work', priority: 'P2' }],
                },
            });
            const row0 = (
                await binding.invoke<unknown, { works: Array<Record<string, unknown>> }>('diy.works.list', {
                    input: { projectId: project.id },
                })
            ).works.find((row) => row['id'] === work.id);
            expect(row0).toBeDefined();
            expect(typeof row0?.['lastActivityAt']).toBe('number');
            // 新建 Work 后至少是创建 / 更新时刻
            expect(row0?.['lastActivityAt']).toBeGreaterThan(0);

            // chat.list 不再有 focusWork 投影（去聚焦）
            const chats = await binding.invoke<unknown, Array<Record<string, unknown>>>('diy.chat.list', {
                input: {},
            });
            const projectRow = chats.find((row) => row['id'] === project.id);
            expect(projectRow).toBeDefined();
            expect(projectRow).not.toHaveProperty('focusWork');

            // 发带 ref:task 的消息 → 不再有聚焦副作用
            await binding.invoke(
                'diy.chat.send',
                {
                    input: {
                        chatId: project.id,
                        text: `看这个 ${refLinkOf('task', work.id, '#1')}`,
                    },
                },
                { header: { actor: { kind: 'human', id: '我' }, via: 'ui' } },
            );
            const chatsAfterRef = await binding.invoke<unknown, Array<Record<string, unknown>>>('diy.chat.list', {
                input: {},
            });
            expect(chatsAfterRef.find((row) => row['id'] === project.id)).not.toHaveProperty('focusWork');

            // 种一条 WorkItem（updatedAt=现在）+ 一条更晚的 journal → lastActivityAt 取最晚那个来源
            const seed = openStore(join(home, 'diy.db'));
            const laterAt = Date.now() + 60_000;
            try {
                seed.saveWorkItem({ workId: work.id, workitem: '活动时间的条目', status: 'open' });
                seed.appendJournal(work.id, { kind: 'decision', text: '记一条活动', at: laterAt });
            } finally {
                seed.db.close();
            }
            const after = await binding.invoke<unknown, { works: Array<{ id: string; lastActivityAt?: number }> }>(
                'diy.works.list',
                { input: { projectId: project.id } },
            );
            const row = after.works.find((item) => item.id === work.id);
            expect(row?.lastActivityAt).toBe(laterAt);
        } finally {
            transport.close();
        }
    });

    it('派 worker：Work 没有聊天房也能派 worker，派活者 = Work.owner_bot_id（dir bot）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const project = await binding.invoke<unknown, { id: string }>('diy.projects.create', {
                input: { name: '委派项目', dir: '/tmp/diy-tbc-delegation' },
            });
            const work = await binding.invoke<unknown, WorkRow>('diy.works.create', {
                input: {
                    projectId: project.id,
                    title: '委派父 Work',
                    workItems: [{ workitem: '做委派父 Work', priority: 'P2' }],
                },
            });
            const seed = openStore(join(home, 'diy.db'));
            try {
                seed.saveWorkItem({ workId: work.id, workitem: '委派测试条目', status: 'open' });
            } finally {
                seed.db.close();
            }
            const spawned = await binding.invoke<
                unknown,
                { worker: { workerBotId: string; fencingToken: number }; created: boolean }
            >('diy.works.spawn', {
                input: {
                    workId: work.id,
                    requestId: 'conv-delegate-1',
                    title: 'worker 子任务',
                    autoStart: false,
                },
            });
            expect(spawned.created).toBe(true);
            const workers = await binding.invoke<
                unknown,
                { workers: Array<{ parentBotId: string; workId: string; workerBotId: string }> }
            >('diy.works.worker.list', { input: { workId: work.id } });
            expect(workers.workers).toHaveLength(1);
            expect(workers.workers[0]?.parentBotId).toBe(work.ownerBotId);
            expect(workers.workers[0]?.workId).toBe(work.id);
        } finally {
            transport.close();
        }
    });

    describe('u70：dir bot 新建防重（同目录拒绝 / 同名自动加序号）', () => {
        it('project bot 必须绑定目录：projects.create 不带 dir 被拒', async () => {
            const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
            const binding = new ChannelClientBinding(transport);
            try {
                await expect(
                    binding.invoke('diy.projects.create', { input: { name: '无目录项目' } }),
                ).rejects.toThrow();
            } finally {
                transport.close();
            }
        });

        it('同目录再建被拒；不同目录同名自动加序号', async () => {
            const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
            const binding = new ChannelClientBinding(transport);
            try {
                const first = await binding.invoke<unknown, { id: string; name?: string; number?: number }>(
                    'diy.projects.create',
                    { input: { name: 'foo', dir: '/tmp/diy-u70-test/a/foo' } },
                );
                expect(first.id).toBeTruthy();
                expect(typeof first.number).toBe('number');
                // 同目录（带尾部斜杠 / 未规范化写法）→ 拒
                await expect(
                    binding.invoke('diy.projects.create', {
                        input: { name: 'foo2', dir: '/tmp/diy-u70-test/a/foo/' },
                    }),
                ).rejects.toThrow(/已经有.*dir bot/);
                // 不同目录同名 → 名称自动加序号（不产生两个同名 bot）
                const second = await binding.invoke<unknown, { id: string; name?: string; number?: number }>(
                    'diy.projects.create',
                    { input: { name: 'foo', dir: '/tmp/diy-u70-test/b/foo' } },
                );
                expect(second.id).not.toBe(first.id);
                expect(second.number).not.toBe(first.number);
                const list = await binding.invoke<unknown, Array<Record<string, unknown>>>('diy.chat.list', {
                    input: {},
                });
                const names = list.filter((row) => row['type'] === 'project').map((row) => String(row['name'] ?? ''));
                expect(names).toContain('foo');
                expect(names).toContain('foo 2');
            } finally {
                transport.close();
            }
        });
    });
});
