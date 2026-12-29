// task-bot-convergence.test.ts —— 批 11 / u43（task bot 收敛）的服务面：
//
// 钉：listChats 不再派生 task 房；
//     2026-12-28 u80 去聚焦：没有聚焦指针；dir bot 房 vars.works 平权列全部 open Work（无 focused）；
//     域工具一律显式传 workId（缺 / 越界给可读错误），写到传入的那个 Work。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import type { AgentEvent, Chat, RunOptions } from '@diy-agent/agent';

import { TEST_PROJECT_ID, openTestStore, seedBot } from './test-store';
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
        });
        // 读回 Work（Work 级覆盖三列 2026-12-28 已删）
        const task = store.taskOf('task:a1');
        expect(task).toMatchObject({ ownerBotId: 'bot-dir-a' });
        expect(task).not.toHaveProperty('modelKey');
        const chats = store.listChats();
        expect(chats.some((chat) => chat.type === 'task' || chat.id === 'task:a1')).toBe(false);
        expect(chats.some((chat) => chat.id === 'proj:a')).toBe(true);
    });

    it('去聚焦（u80）：Store 不再有聚焦指针方法（无 chat_focus_work 读写口）', () => {
        const store = openTestStore();
        expect('focusWorkOf' in store).toBe(false);
        expect('setFocusWork' in store).toBe(false);
    });
});

describe('dir bot 房去聚焦（BotRuntime 上下文与工具，u80）', () => {
    function projectSpec(id = 'proj:focus'): Chat {
        return {
            id,
            type: 'project',
            data: { name: '聚焦项目' },
            botId: BOT_A.id,
        };
    }

    function seedWorks(store: ReturnType<typeof openTestStore>, projectId = 'proj:focus'): void {
        store.saveProject({ id: projectId, name: '项目', dir: null, createdAt: 1 });
        store.saveTask({
            id: 'work-1',
            title: '工作一',
            projectId,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
            ownerBotId: BOT_A.id,
        });
        store.saveTask({
            id: 'work-2',
            title: '工作二',
            projectId,
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
            ownerBotId: BOT_A.id,
        });
    }

    it('dir bot 房 vars.works 平权列全部 open Work（无 focused 标志）/ 没有 vars.work', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'entity-works-'));
        try {
            const spec = projectSpec();
            const store = openTestStore();
            seedWorks(store);
            store.saveWorkItem({ taskId: 'work-1', workitem: '工作一项', status: 'open' });
            store.saveWorkItem({ taskId: 'work-2', workitem: '工作二项', status: 'open' });
            const h = await makeChat({ spec, store, cwd: dir, skillsRoot: join(dir, 'skills') });
            const after = await h.chat.nextRequestEstimate();
            const body = JSON.parse(after.text) as { system?: string };
            const sys = JSON.parse(body.system ?? '{}') as Record<
                string,
                { vars?: Record<string, unknown>; help?: unknown }
            >;
            const works = sys['works']?.vars as Record<string, Record<string, unknown>> | undefined;
            expect(works).toBeDefined();
            const entries = Object.values(works ?? {});
            expect(entries.map((entry) => entry['id']).sort()).toEqual(['work-1', 'work-2']);
            for (const entry of entries) expect(entry).not.toHaveProperty('focused');
            expect(JSON.stringify(works)).toContain('工作一项');
            expect(JSON.stringify(works)).toContain('工作二项');
            expect(sys['work']).toBeUndefined();
            expect(sys['workItems']).toBeUndefined();
            expect(sys).not.toHaveProperty('batches');
            // 工具面：账本 / 产物 / 租约工具都在
            expect(after.text).toContain('"workitem_upsert"');
            expect(after.text).toContain('"work_artifact"');
            expect(after.text).toContain('"worker_lease_acquire"');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('工具绑定：workId 必填；缺 → 可读错误；显式给 → 写到那个 Work；别的项目 Work 拒', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'entity-works-tools-'));
        try {
            const spec = projectSpec();
            const store = openTestStore();
            seedWorks(store);
            store.saveProject({ id: 'proj:other', name: '别的项目', dir: null, createdAt: 1 });
            store.saveTask({
                id: 'work-other',
                title: '别人的工作',
                projectId: 'proj:other',
                dir: null,
                status: 'open',
                closedAt: null,
                pinnedAt: null,
                ownerBotId: BOT_A.id,
            });
            const calls: Array<{ input: Record<string, unknown>; outcome: unknown }> = [];
            let nextInput: Record<string, unknown> | null = null;
            const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
                await input.takeDelta?.();
                const tool = input.tools?.['workitem_upsert'] as unknown as {
                    execute: (args: unknown, options: unknown) => Promise<unknown>;
                };
                let outcome: unknown;
                try {
                    outcome = await tool.execute(nextInput ?? {}, {} as never);
                } catch (error) {
                    outcome = { error: error instanceof Error ? error.message : String(error) };
                }
                calls.push({ input: nextInput ?? {}, outcome });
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

            const h = await makeChat({ spec, store, cwd: dir, skillsRoot: join(dir, 'skills'), run });

            // 不传 workId → 可读错误（不再默认到某个 Work）
            nextInput = { items: [{ workitem: '缺 id' }] };
            await h.chat.say({ text: '记一条', author: HUMAN });
            await waitFor(() => calls.length === 1);
            expect(JSON.stringify(calls[0]?.outcome)).toContain('workId 必填');

            // 别的项目的 Work → 拒（范围校验）
            nextInput = { workId: 'work-other', items: [{ workitem: '越界' }] };
            await h.chat.say({ text: '再记一条', author: HUMAN });
            await waitFor(() => calls.length === 2);
            expect(JSON.stringify(calls[1]?.outcome)).toContain('不属于本项目');
            expect(store.listWorkItems('work-other')).toHaveLength(0);

            // 显式给 work-2 → 写到 work-2（不碰 work-1）
            nextInput = { workId: 'work-2', items: [{ workitem: '显式写入' }] };
            await h.chat.say({ text: '记到工作二', author: HUMAN });
            await waitFor(() => calls.length === 3);
            expect(JSON.stringify(calls[2]?.outcome)).not.toContain('error');
            expect(store.listWorkItems('work-2')).toHaveLength(1);
            expect(store.listWorkItems('work-1')).toHaveLength(0);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
    it('worker 房：租约领的 Work 进 vars.works（无 focused）；workId 只能是租约那个', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'entity-worker-works-'));
        try {
            const store = openTestStore();
            seedWorks(store, TEST_PROJECT_ID);
            seedBot(store, { id: BOT_A.id, type: 'project', domainId: TEST_PROJECT_ID });
            store.saveProject({ id: 'proj:other', name: '别的项目', dir: null, createdAt: 1 });
            store.saveTask({
                id: 'work-other',
                title: '别人的工作',
                projectId: 'proj:other',
                dir: null,
                status: 'open',
                closedAt: null,
                pinnedAt: null,
                ownerBotId: BOT_A.id,
            });
            store.db.prepare("UPDATE work_tasks SET owner_bot_id = ? WHERE id IN ('work-1','work-2')").run(BOT_A.id);
            const lease = store.acquireWorkerLease({ workId: 'work-2', parentBotId: BOT_A.id });
            const workerSpec = store.workerChatOf(lease.sessionId);
            expect(workerSpec?.type).toBe('worker');
            if (workerSpec === undefined) throw new Error('没有 worker 会话投影');

            const outcomes: unknown[] = [];
            let nextArgs: Record<string, unknown> = {};
            const run = async function* (input: RunOptions): AsyncIterable<AgentEvent> {
                await input.takeDelta?.();
                const tool = input.tools?.['workitem_list'] as unknown as {
                    execute: (args: unknown, options: unknown) => Promise<unknown>;
                };
                let outcome: unknown;
                try {
                    outcome = await tool.execute(nextArgs, {} as never);
                } catch (error) {
                    outcome = { error: error instanceof Error ? error.message : String(error) };
                }
                outcomes.push(outcome);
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
            const h = await makeChat({
                spec: workerSpec,
                store,
                cwd: dir,
                skillsRoot: join(dir, 'skills'),
                run,
            });
            const estimate = await h.chat.nextRequestEstimate();
            const body = JSON.parse(estimate.text) as { system?: string };
            const sys = JSON.parse(body.system ?? '{}') as Record<string, { vars?: Record<string, unknown> }>;
            const works = sys['works']?.vars as Record<string, Record<string, unknown>> | undefined;
            const entries = Object.values(works ?? {});
            expect(entries.map((entry) => entry['id'])).toEqual(['work-2']);
            expect(entries[0]).not.toHaveProperty('focused');

            // 别的 Work → 拒；租约那个 → 通
            nextArgs = { workId: 'work-1' };
            await h.chat.say({ text: '看别的 Work', author: HUMAN });
            await waitFor(() => outcomes.length === 1);
            expect(JSON.stringify(outcomes[0])).toContain('不在这个 worker 的租约里');
            nextArgs = { workId: 'work-2' };
            await h.chat.say({ text: '看租约的 Work', author: HUMAN });
            await waitFor(() => outcomes.length === 2);
            expect(JSON.stringify(outcomes[1])).toContain('"items"');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

void TEST_PROJECT_ID;
