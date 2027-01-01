// approval-switch.test.ts —— Work 审批开关分级 + auto 挡自动验收（2026-12-30 Work #276）。
//
// 钉：
//   · 生效顺序 Work → project bot → 全局 → auto（RPC 回包 / 落库 / 上下文 vars）；
//   · project bot 开关落 `agent_bots.approval_mode`（迁移 160），projects.update({ approvalMode }) 读写；
//   · auto 挡下 **不自动关**（WorkItem 全 done 也不会自动归档）—— 要单独调 works.accept；
//   · works.accept 带结案描述 `note` → 落 work_events（kind = settled）+ journal；
//   · human 挡（含 project bot 覆盖）拒 bot 调的 accept；切回 auto 后 bot 可收；
//   · 幂等：已 closed 的 Work 再收不重复落 settled 事件。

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
let prevModelEnv: { home: string | undefined; config: string | undefined } | undefined;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-approval-'));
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

async function waitFor(check: () => Promise<boolean>, timeoutMs = 3000): Promise<void> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('waitFor 超时');
}

async function disableFlowLoop(binding: ChannelClientBinding): Promise<void> {
    // 测试数据根是全新的（flow-loop 默认开着）—— 本功能测的是 flow-loop 停用（prod 现状）后的接管
    await binding.invoke('diy.flowLoop.saveSettings', {
        input: { readonly: true, autoAccept: false, notify: false, scanIntervalMs: 0 },
    });
}

async function seedDoneItem(workId: string, workitem: string): Promise<void> {
    const seed = openStore(join(home, 'diy.db'));
    try {
        seed.saveWorkItem({ workId, workitem, status: 'done' });
    } finally {
        seed.db.close();
    }
}

interface WorkRow {
    id: string;
    status?: string;
    approvalMode?: string | null;
}

async function workOf(binding: ChannelClientBinding, id: string): Promise<WorkRow | undefined> {
    const res = await binding.invoke<unknown, { works: WorkRow[] }>('diy.works.list', { input: {} });
    return res.works.find((work) => work.id === id);
}

describe('审批开关分级（Work #276）', () => {
    it('project bot 开关：projects.update({ approvalMode }) 落库 / 回显 / 清空；project 行带 approvalMode', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            interface ChatRow {
                id: string;
                type: string;
                approvalMode?: string;
            }
            const listed = async (): Promise<ChatRow | undefined> =>
                (await binding.invoke<unknown, ChatRow[]>('diy.chat.list', { input: {} })).find(
                    (row) => row.id === 'proj:diy',
                );

            expect((await listed())?.approvalMode).toBeUndefined();
            const updated = await binding.invoke<unknown, ChatRow>('diy.projects.update', {
                input: { id: 'proj:diy', approvalMode: 'human' },
            });
            expect(updated.approvalMode).toBe('human');
            expect((await listed())?.approvalMode).toBe('human');

            const seed = openStore(join(home, 'diy.db'));
            try {
                const row = seed.db
                    .prepare("SELECT approval_mode FROM agent_bots WHERE domain_id = 'proj:diy' AND type = 'project'")
                    .get() as { approval_mode?: string | null } | undefined;
                expect(row?.approval_mode).toBe('human');
            } finally {
                seed.db.close();
            }

            // 清空 = 跟随全局（字段从回包 / 行里消失）
            const cleared = await binding.invoke<unknown, ChatRow>('diy.projects.update', {
                input: { id: 'proj:diy', approvalMode: null },
            });
            expect(cleared.approvalMode).toBeUndefined();
            expect((await listed())?.approvalMode).toBeUndefined();

            // data.approvalMode 不能绕过顶层校验
            const bypassed = await binding.invoke<unknown, ChatRow>('diy.projects.update', {
                input: { id: 'proj:diy', data: { approvalMode: 'human' } },
            });
            expect(bypassed.approvalMode).toBeUndefined();
        } finally {
            transport.close();
        }
    });

    it('上下文 vars.works.approvalMode = 生效挡（project bot 覆盖 / Work 覆写压过它）', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            const textOf = async (): Promise<string> =>
                (
                    await binding.invoke<unknown, { text: string }>('diy.workItems.text', {
                        input: { id: 'task:t-001' },
                    })
                ).text;

            // 默认全局 auto
            expect(await textOf()).toMatch(/approvalMode:\s*['"]?auto['"]?/);

            await binding.invoke('diy.projects.update', { input: { id: 'proj:diy', approvalMode: 'human' } });
            expect(await textOf()).toMatch(/approvalMode:\s*['"]?human['"]?/);

            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', approvalMode: 'auto' } });
            expect(await textOf()).toMatch(/approvalMode:\s*['"]?auto['"]?/);
        } finally {
            transport.close();
        }
    });
});

describe('auto 挡：不自动关 Work；调 works.accept(带结案描述) 才结案（2026-12-30）', () => {
    it('done WorkItem 不会自动归档；works.accept({ note }) → closed，结案描述落 work_events(settled) + journal', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await disableFlowLoop(binding);
            await seedDoneItem('task:t-001', '自动验收的活');
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', approvalMode: 'auto' } });
            // 不再自动收：等一段时间 Work 仍是 open
            await new Promise((resolve) => setTimeout(resolve, 220));
            expect((await workOf(binding, 'task:t-001'))?.status).toBe('open');

            // 单独调 works.accept（actor = bot）+ 结案描述
            const res = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: {
                    id: 'task:t-001',
                    note: '两条都做完，测试通过'
                },
            }, { header: { actor: { kind: 'bot', id: 'bot-dir' } } });
            expect(res).toMatchObject({ ok: true, status: 'closed' });

            const events = await binding.invoke<unknown, { events: Array<Record<string, unknown>> }>(
                'diy.works.events',
                { input: { id: 'task:t-001' } },
            );
            const settled = events.events.filter((event) => event['kind'] === 'settled');
            expect(settled).toHaveLength(1);
            expect(settled[0]?.['data']).toMatchObject({ note: '两条都做完，测试通过', by: 'bot' });

            const journal = await binding.invoke<unknown, { entries: Array<{ kind: string; text: string }> }>(
                'diy.journal.list',
                { input: { id: 'task:t-001' } },
            );
            expect(
                journal.entries.some(
                    (entry) => entry.kind === 'decision' && entry.text.includes('两条都做完，测试通过'),
                ),
            ).toBe(true);

            // 幂等：再调一次仍 closed，不重复落 settled 事件
            await binding.invoke('diy.works.accept', {
                input: { id: 'task:t-001' },
            }, { header: { actor: { kind: 'bot', id: 'bot-dir' } } });
            const events2 = await binding.invoke<unknown, { events: Array<Record<string, unknown>> }>(
                'diy.works.events',
                { input: { id: 'task:t-001' } },
            );
            expect(events2.events.filter((event) => event['kind'] === 'settled')).toHaveLength(1);
        } finally {
            transport.close();
        }
    });

    it('project bot = human 覆盖全局 auto：bot 调 accept 被拒；切回 auto 后 bot 可收', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await disableFlowLoop(binding);
            await binding.invoke('diy.projects.update', { input: { id: 'proj:diy', approvalMode: 'human' } });
            await seedDoneItem('task:t-001', '人接管时等人验收的活');
            await expect(
                binding.invoke('diy.works.accept', {
                    input: { id: 'task:t-001' },
                }, { header: { actor: { kind: 'bot', id: 'bot-dir' } } }),
            ).rejects.toThrow(/人参与/);
            expect((await workOf(binding, 'task:t-001'))?.status).toBe('open');

            // project bot 切回 auto → bot 调 accept 可收
            await binding.invoke('diy.projects.update', { input: { id: 'proj:diy', approvalMode: 'auto' } });
            const res = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: 'task:t-001', note: '收工' },
            }, { header: { actor: { kind: 'bot', id: 'bot-dir' } } });
            expect(res).toMatchObject({ ok: true, status: 'closed' });
        } finally {
            transport.close();
        }
    });

    it('Work 覆写 auto 压过 project bot human：bot 调 accept 可收', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await disableFlowLoop(binding);
            await binding.invoke('diy.projects.update', { input: { id: 'proj:diy', approvalMode: 'human' } });
            await seedDoneItem('task:t-001', 'Work 自己覆写 auto 的活');
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', approvalMode: 'auto' } });
            const res = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: 'task:t-001', note: 'Work 覆写 auto' },
            }, { header: { actor: { kind: 'bot', id: 'bot-dir' } } });
            expect(res).toMatchObject({ ok: true, status: 'closed' });
        } finally {
            transport.close();
        }
    });
});
