// task-bot-convergence.test.ts —— 批 11 / u43（task bot 收敛）的服务面：
//
// 钉：listChats 不再派生 task 房；focusWorkOf/setFocusWork（含 Work 被删懒清）；
//     dir bot 房聚焦 Work 时 vars.work / 账本上下文 / 域工具绑定到聚焦 Work；
//     没聚焦时域工具给可读错误。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { AgentEvent, Chat, RunOptions } from '@diy-agent/agent';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { BOT_A, HUMAN, makeChat, waitFor } from './support/harness';

describe('listChats / 聚焦 Work（store）', () => {
    it('listChats 只给 dir bot 房（project）+ 内置房，不再派生 task 房', () => {
        const store = openTestStore();
        store.saveProject({ id: 'proj:a', name: '项目 A', dir: null, createdAt: 1 });
        store.saveTask({
            id: 'task:a1',
            title: 'Work 一',
            projectId: 'proj:a',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
            ownerBotId: 'bot-dir-a',
            modelKey: 'm-work',
            reasoningEffort: 'high',
            instructions: 'Work 指令',
        });
        // 读回 Work 覆盖列
        const task = store.taskOf('task:a1');
        expect(task).toMatchObject({
            ownerBotId: 'bot-dir-a',
            modelKey: 'm-work',
            reasoningEffort: 'high',
            instructions: 'Work 指令',
        });
        const chats = store.listChats();
        expect(chats.some((chat) => chat.type === 'task' || chat.id === 'task:a1')).toBe(false);
        expect(chats.some((chat) => chat.id === 'proj:a')).toBe(true);
    });

    it('setFocusWork / focusWorkOf；Work 被删 → 懒清指针；删房也清指针', () => {
        const store = openTestStore();
        store.saveProject({ id: 'proj:f', name: '项目 F', dir: null, createdAt: 1 });
        store.saveTask({
            id: 'work:f1',
            title: 'Work F1',
            projectId: 'proj:f',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        expect(store.focusWorkOf('proj:f')).toBeUndefined();
        store.setFocusWork('proj:f', 'work:f1');
        expect(store.focusWorkOf('proj:f')).toBe('work:f1');
        // 删 Work（deleteChat）→ 指向它的指针清掉
        store.deleteChat('work:f1');
        expect(store.focusWorkOf('proj:f')).toBeUndefined();

        // 另一种：Work 行直接从表里没了（删房没走清指针那条路）→ 读时懒清
        store.saveTask({
            id: 'work:f2',
            title: 'Work F2',
            projectId: 'proj:f',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        store.setFocusWork('proj:f', 'work:f2');
        store.db.prepare('DELETE FROM work_tasks WHERE id = ?').run('work:f2');
        expect(store.focusWorkOf('proj:f')).toBeUndefined();
        // 删房（project 房）清它自己的指针
        store.saveTask({
            id: 'work:f3',
            title: 'Work F3',
            projectId: 'proj:f',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        store.setFocusWork('proj:f', 'work:f3');
        store.deleteChat('proj:f');
        expect(store.focusWorkOf('proj:f')).toBeUndefined();
    });
});

describe('dir bot 房聚焦 Work（BotRuntime 上下文与工具）', () => {
    function projectSpec(): Chat {
        return {
            id: 'proj:focus',
            type: 'project',
            data: { name: '聚焦项目' },
            botId: BOT_A.id,
        };
    }

    function seedFocusWork(store: ReturnType<typeof openTestStore>): void {
        store.saveProject({ id: 'proj:focus', name: '聚焦项目', dir: null, createdAt: 1 });
        store.saveTask({
            id: 'work-1',
            title: '聚焦工作',
            projectId: 'proj:focus',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
            ownerBotId: BOT_A.id,
            modelKey: 'm-work',
            reasoningEffort: 'low',
            instructions: 'Work 级指令：优先于 dir bot 的默认',
        });
    }

    it('没聚焦不投 vars.work / 账本节；聚焦后 vars.work + 账本 + 工具都指到聚焦 Work', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'entity-focus-'));
        try {
            const spec = projectSpec();
            // 没聚焦
            const storeBefore = openTestStore();
            seedFocusWork(storeBefore);
            const hBefore = await makeChat({ spec, store: storeBefore, cwd: dir, skillsRoot: join(dir, 'skills') });
            const before = await hBefore.chat.nextRequestEstimate();
            const bodyBefore = JSON.parse(before.text) as { system?: string };
            const sysBefore = JSON.parse(bodyBefore.system ?? '{}') as Record<string, { vars?: Record<string, unknown> }>;
            expect(sysBefore['work']?.vars).toBeUndefined();
            expect(sysBefore['workItems']?.vars).toBeUndefined();
            expect(sysBefore['batches']?.vars).toBeUndefined();

            // 聚焦后新开一个房间（system 快照按聚焦态装配）
            const store = openTestStore();
            seedFocusWork(store);
            store.saveBatch({ taskId: 'work-1', title: '聚焦批' });
            store.setFocusWork('proj:focus', 'work-1');
            const h = await makeChat({ spec, store, cwd: dir, skillsRoot: join(dir, 'skills') });
            const after = await h.chat.nextRequestEstimate();
            const bodyAfter = JSON.parse(after.text) as { system?: string };
            const sysAfter = JSON.parse(bodyAfter.system ?? '{}') as Record<string, { vars?: Record<string, unknown>; help?: unknown }>;
            expect(sysAfter['work']?.vars).toMatchObject({
                id: 'work-1',
                number: expect.any(Number),
                title: '聚焦工作',
                status: 'open',
                projectId: 'proj:focus',
                ownerBotId: BOT_A.id,
                modelKey: 'm-work',
                reasoningEffort: 'low',
                instructions: 'Work 级指令：优先于 dir bot 的默认',
            });
            // help 里标明 instructions 覆盖优先于 dir bot
            expect(JSON.stringify(sysAfter['work']?.help)).toContain('优先于 dir bot');
            expect(sysAfter['workItems']?.vars).toBeDefined();
            expect(sysAfter['batches']?.vars).toBeDefined();
            // 工具面：账本 / 产物 / 租约工具都在
            expect(after.text).toContain('"workitem_upsert"');
            expect(after.text).toContain('"work_artifact"');
            expect(after.text).toContain('"worker_lease_acquire"');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('工具绑定：无聚焦 → 可读错误；聚焦后写到聚焦 Work', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'entity-focus-tools-'));
        try {
            const spec = projectSpec();
            const store = openTestStore();
            seedFocusWork(store);
            let outcome: unknown;
            const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
                // 真 agent 在起跑前会取一次上下文增量（takeDelta → BotRuntime.refreshContextData）
                await input.takeDelta?.();
                const tool = input.tools?.['batch'] as unknown as {
                    execute: (args: unknown, options: unknown) => Promise<unknown>;
                };
                try {
                    outcome = await tool.execute({ action: 'create', title: '聚焦批' }, {} as never);
                } catch (error) {
                    outcome = { error: error instanceof Error ? error.message : String(error) };
                }
                const turnId = input.turnId ?? 'turn';
                yield { seq: 1, type: 'run.started', turnId, messageId: 'msg-1' };
                yield { seq: 2, type: 'text.delta', messageId: 'msg-1', delta: 'ok' };
                input.onStepTranscript?.([{ role: 'assistant', content: [{ type: 'text', text: 'ok' }] }]);
                yield {
                    seq: 3,
                    type: 'run.finished',
                    turnId,
                    finishReason: 'stop',
                    steps: 1,
                    maxOutputTokens: input.maxOutputTokens ?? 0,
                };
                yield { seq: 4, type: 'message.completed', messageId: 'msg-1' };
                yield { seq: 5, type: 'run.completed', turnId };
            };

            // 无聚焦
            const h = await makeChat({ spec, store, cwd: dir, skillsRoot: join(dir, 'skills'), run });
            await h.chat.say({ text: '建个批', author: HUMAN });
            await waitFor(() => outcome !== undefined);
            expect(JSON.stringify(outcome)).toContain('当前没有聚焦 Work');
            outcome = undefined;

            // 聚焦 work-1 → 工具写到 work-1 的账本
            store.setFocusWork('proj:focus', 'work-1');
            await h.chat.say({ text: '再建个批', author: HUMAN });
            await waitFor(() => outcome !== undefined);
            expect(JSON.stringify(outcome)).not.toContain('当前没有聚焦 Work');
            expect(store.listBatches('work-1').length).toBe(1);
            expect(store.listBatches('proj:focus').length).toBe(0);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

void TEST_PROJECT_ID;
