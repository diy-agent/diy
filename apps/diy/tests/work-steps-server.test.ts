// work-steps-server.test.ts —— work_steps 后续三项（Work #287）：归档 blocker + escalate ask 回答回写。
//
// 钉：
//   · 有 open/waiting step 时：auto 挡不自动验收、works.accept 报 work/steps-open；取消后可以验收；
//   · escalate ask 的回答（skip / cancel / retry / takeover）直接回写对应 step（不等 owner bot 再调工具）；
//   · 旧 rev / 已终态的 step 不被过期卡回写。

import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ChannelClientBinding } from '@diy-agent/rpc';
import { WsTransport, connectWs } from '@diy-agent/rpc/ws/browser';
import { openStore } from '@diy-agent/entity-runtime';
import { seedSampleChats } from '@diy-agent/diy-maintenance';
import { resolveConfig } from '@diy-agent/diy-runtime';
import type { AskAnswer, AskRequest } from '@diy-agent/protocol';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { applyWorkStepAskAnswer, createDiyApp, workStepAskTag, type DiyApp } from '../server/app';

const moduleDir = join(import.meta.dirname, '..');
let home = '';
let app: DiyApp;
let server: Server;
let rpcUrl = '';
let prevModelEnv: { home: string | undefined; config: string | undefined } | undefined;

beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'diy-work-steps-'));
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

async function disableFlowLoop(binding: ChannelClientBinding): Promise<void> {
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

const HUMAN_ACTOR = { kind: 'human', id: '我' } as const;

interface WorkRow {
    id: string;
    status?: string;
}

async function workOf(binding: ChannelClientBinding, id: string): Promise<WorkRow | undefined> {
    const res = await binding.invoke<unknown, { works: WorkRow[] }>('diy.works.list', { input: {} });
    return res.works.find((work) => work.id === id);
}

describe('work_steps 归档 blocker（Work #287）', () => {
    it('未完成 step 挡 auto 挡验收与 works.accept；取消后验收通过', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await disableFlowLoop(binding);
            await seedDoneItem('task:t-001', '带步骤的活');
            await binding.invoke('diy.works.steps.add', {
                input: { workId: 'task:t-001', id: 'review', title: '等审', type: 'wait', data: { to: 'dev' } },
            });
            // 触发 auto 挡调度：有未完成 step → 不自动收
            await binding.invoke('diy.works.update', { input: { id: 'task:t-001', approvalMode: 'auto' } });
            await new Promise((resolve) => setTimeout(resolve, 220));
            expect((await workOf(binding, 'task:t-001'))?.status).toBe('open');

            await expect(
                binding.invoke('diy.works.accept', { input: { id: 'task:t-001'} }, { header: { actor: HUMAN_ACTOR } }),
            ).rejects.toThrow(/步骤未完成/);

            // 取消 step（不再挡）→ 验收通过
            await binding.invoke('diy.works.steps.cancel', {
                input: { workId: 'task:t-001', id: 'review', reason: '测试：不再需要' },
            });
            const accepted = await binding.invoke<unknown, { ok: boolean; status: string }>('diy.works.accept', {
                input: { id: 'task:t-001'},
            }, { header: { actor: HUMAN_ACTOR } });
            expect(accepted.ok).toBe(true);
            expect(accepted.status).toBe('closed');
        } finally {
            transport.close();
        }
    });
});

describe('work_steps escalate ask 回答回写（Work #287）', () => {
    const answerOf = (value: string): AskAnswer => ({ answers: [{ id: 'q1', values: [value] }] });
    const requestOf = (step: { workId: string; id: string; rev: number }): AskRequest => ({
        askId: 'ask-test',
        questions: [{ id: 'q1', question: '怎么处理？', kind: 'choice' }],
        note: `${workStepAskTag(step)} Work ${step.workId} / step ${step.id}`,
        at: 0,
    });

    async function waitingStep(binding: ChannelClientBinding, workId: string, id: string, to: string): Promise<void> {
        await binding.invoke('diy.works.steps.add', {
            input: { workId, id, title: `等 ${to}`, type: 'wait', data: { to, retry: { attempts: 0, max: 1 } } },
        });
        await binding.invoke('diy.works.steps.notify', {
            input: { workId, id, reason: 'sent', nextAt: 1 },
        });
        await binding.invoke('diy.works.steps.notify', { input: { workId, id, reason: 'escalate' } });
    }

    async function stepOf(
        binding: ChannelClientBinding,
        workId: string,
        id: string,
    ): Promise<{ status?: string; rev?: number; data?: { retry?: { attempts?: number; nextAt?: number } } } | undefined> {
        const res = await binding.invoke<unknown, { steps: Array<Record<string, unknown>> }>('diy.works.steps.list', {
            input: { workId },
        });
        const row = res.steps.find((step) => step['id'] === id);
        return row as never;
    }

    it('skip → done；cancel → cancelled；retry → attempts 清零 + nextAt 重排；takeover → 状态不变 + journal 留痕', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await waitingStep(binding, 'task:t-001', 'skip-me', 'dev');
            await applyWorkStepAskAnswer(
                requestOf({ workId: 'task:t-001', id: 'skip-me', rev: 1 }),
                answerOf('skip'),
            );
            expect((await stepOf(binding, 'task:t-001', 'skip-me'))?.status).toBe('done');

            await waitingStep(binding, 'task:t-001', 'cancel-me', 'dev');
            await applyWorkStepAskAnswer(
                requestOf({ workId: 'task:t-001', id: 'cancel-me', rev: 1 }),
                answerOf('cancel'),
            );
            expect((await stepOf(binding, 'task:t-001', 'cancel-me'))?.status).toBe('cancelled');

            await waitingStep(binding, 'task:t-001', 'retry-me', 'dev');
            const before = Date.now();
            await applyWorkStepAskAnswer(
                requestOf({ workId: 'task:t-001', id: 'retry-me', rev: 1 }),
                answerOf('retry'),
            );
            const retried = await stepOf(binding, 'task:t-001', 'retry-me');
            expect(retried?.status).toBe('waiting');
            expect(retried?.data?.retry?.attempts).toBe(0);
            expect(retried?.data?.retry?.nextAt).toBeGreaterThanOrEqual(before);

            await waitingStep(binding, 'task:t-001', 'takeover-me', 'dev');
            await applyWorkStepAskAnswer(
                requestOf({ workId: 'task:t-001', id: 'takeover-me', rev: 1 }),
                answerOf('takeover'),
            );
            expect((await stepOf(binding, 'task:t-001', 'takeover-me'))?.status).toBe('waiting');
            const journal = await binding.invoke<unknown, { entries: Array<{ kind: string; text: string }> }>(
                'diy.journal.list',
                { input: { id: 'task:t-001' } },
            );
            expect(journal.entries.some((entry) => entry.text.includes('人工接管'))).toBe(true);
        } finally {
            transport.close();
        }
    });

    it('过期卡（旧 rev）不回写', async () => {
        const transport = new WsTransport(await connectWs(rpcUrl, { timeoutMs: 2_000 }));
        const binding = new ChannelClientBinding(transport);
        try {
            await waitingStep(binding, 'task:t-001', 'stale-me', 'dev');
            await applyWorkStepAskAnswer(
                requestOf({ workId: 'task:t-001', id: 'stale-me', rev: 999 }),
                answerOf('skip'),
            );
            expect((await stepOf(binding, 'task:t-001', 'stale-me'))?.status).toBe('waiting');
        } finally {
            transport.close();
        }
    });
});
