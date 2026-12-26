// requirement-batch-tool.test.ts —— `batch` 工具（批次唯一写入口）的契约（2026-12-16 批次为中心）。
//
// 用户 2026-12-16 裁：
//   · **验收是人点的**：bot 工具里没有 `accept`（`batch` 的 action 只有 create/update/reply/close/restore）；
//   · plan / todos 是 bot 的内部记录（memo 2026-12-22 已删）；
//   · 取消（close）成员留在批上不动；restore = 恢复取消的批。
//
// 2026-12-20 用户裁（批 10 / u33、u34）：
//   · 批状态**按内容派生**（not_started / in_progress / awaiting_accept / closed）：
//     没有 start 动作、没有 status 字段、多条批可同时进行中；
//   · 建批与需求分开：`requirement_upsert` 的 batch 必填（不再自动建批）。
//
// 仓储层边界在 `requirement-batch.test.ts`；这里只测工具层：action 分发、回包、与 requirement_upsert 的配合。

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { buildChatTools } from '../../chat-tools/src/index';
import { buildWorkTools } from '../../work-tools/src/index';

type Executable = { execute: (input: unknown) => Promise<unknown>; description?: string };

function toolOf(tools: ReturnType<typeof buildChatTools>, name: string): Executable {
    return tools[name] as unknown as Executable;
}

let dir = '';

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'diy2-requirement-batch-tool-'));
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

function setup(taskId = 't1') {
    const store = openTestStore(':memory:');
    store.saveTask({
        id: taskId,
        title: '任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        modelKey: 'm',
    });
    const tools = buildWorkTools({ requirements: { store, taskId } });
    const add = async (requirements: readonly string[], batch?: string): Promise<string[]> => {
        const result = (await toolOf(tools, 'requirement_upsert').execute({
            ...(batch === undefined ? {} : { batch }),
            items: requirements.map((requirement) => ({ requirement })),
        })) as { items: Array<{ id: string }> };
        return result.items.map((item) => item.id);
    };
    const createBatch = async (title: string): Promise<{ id: string; status: string }> =>
        (await toolOf(tools, 'batch').execute({ action: 'create', title })) as { id: string; status: string };
    return { store, tools, taskId, add, createBatch };
}

describe('batch 工具', () => {
    it('batch 动作表：accept 只在自动挡可用（人参与挡拒）；没有 start（状态派生）', async () => {
        const { tools } = setup();
        const batch = toolOf(tools, 'batch') as unknown as {
            inputSchema: { shape: { action: { options: string[] } } };
        };
        expect(batch.inputSchema.shape.action.options.sort()).toEqual([
            'accept',
            'advance',
            'assess',
            'close',
            'create',
            'reject',
            'reply',
            'restore',
            'skip',
            'update',
        ]);
        const names = Object.keys(tools).filter((name) => name.includes('batch'));
        expect(names).toEqual(['batch']);
    });

    it('create：新建的批 status = not_started；加了 open 需求 → in_progress；可多条同时进行中', async () => {
        const { tools, store, taskId, add, createBatch } = setup();
        const created = await createBatch('准备做');
        expect(created).toMatchObject({ id: '1', status: 'not_started' });
        expect(store.batchOf(taskId, '1')?.status).toBe('not_started');

        const second = await createBatch('再来一批');
        expect(second).toMatchObject({ id: '2', status: 'not_started' });

        await add(['A'], '1');
        await add(['B'], '2');
        expect(store.batchOf(taskId, '1')?.status).toBe('in_progress');
        expect(store.batchOf(taskId, '2')?.status).toBe('in_progress');
        expect(tools).toBeDefined();
    });

    it('create 缺 title 报错；update 只写传了的字段（plan / todos / git）；memo 参数已删', async () => {
        const { tools, createBatch } = setup();
        await expect(toolOf(tools, 'batch').execute({ action: 'create' })).rejects.toThrow(/title/);

        const created = await createBatch('一批');
        const updated = (await toolOf(tools, 'batch').execute({
            action: 'update',
            batch: created.id,
            plan: '先改数据层',
            todos: [{ text: '表建好', done: true }, { text: '迁移跑通' }],
            git: [{ worktree: '/tmp/wt' }],
        })) as {
            plan: string;
            todos: Array<{ text: string; done: boolean }>;
            git: Array<{ worktree: string }>;
        };
        expect(updated.plan).toBe('先改数据层');
        expect(updated.todos.map((todo) => [todo.text, todo.done])).toEqual([
            ['表建好', true],
            ['迁移跑通', false],
        ]);
        expect('memo' in updated).toBe(false);
        expect(updated.git).toEqual([{ worktree: '/tmp/wt', branch: '', pr: '' }]);

        // 只改 plan：别的字段原样留着
        const planOnly = (await toolOf(tools, 'batch').execute({ action: 'update', batch: created.id, plan: '改成别做法' })) as {
            plan: string;
            todos: Array<{ text: string }>;
        };
        expect(planOnly.plan).toBe('改成别做法');
        expect(planOnly.todos.map((todo) => todo.text)).toEqual(['表建好', '迁移跑通']);
    });

    it('requirement_upsert 不再自动建批：不给 batch 新建需求直接报错（指路 batch create）', async () => {
        const { tools, store, taskId } = setup();
        await expect(toolOf(tools, 'requirement_upsert').execute({ items: [{ requirement: 'A' }] })).rejects.toThrow(
            /新建需求要给 batch/,
        );
        expect(store.listBatches(taskId)).toHaveLength(0);
    });

    it('显式建批 + requirement_upsert(batch) 落需求；标 done → awaiting_accept；验收归人', async () => {
        const { store, tools, add, taskId, createBatch } = setup();
        await createBatch('一批');
        const [u1, u2] = await add(['A', 'B'], '1');
        expect(store.batchOf(taskId, '1')?.status).toBe('in_progress');

        // bot 标 done
        await toolOf(tools, 'requirement_upsert').execute({
            batch: '1',
            items: [
                { id: u1!, status: 'done' },
                { id: u2!, status: 'done' },
            ],
        });
        expect(store.batchOf(taskId, '1')?.status).toBe('awaiting_accept');

        // 人的验收动作（工具面没有 accept，走 store 模拟 RPC）
        const accepted = store.acceptBatch(taskId, '1');
        expect(accepted.closed.sort()).toEqual([u1, u2].sort());
        expect(store.batchOf(taskId, '1')?.status).toBe('closed');
    });

    it('reply：bot 给人写的修改要求盖章（todo → check）；没收掉会挡验收', async () => {
        const { store, tools, add, createBatch } = setup();
        await createBatch('一批');
        await add(['A'], '1');
        store.annotateBatchNote('t1', '文件名不对', '1');

        const shown = (await toolOf(tools, 'batch').execute({ action: 'update', batch: '1', plan: '看到了' })) as {
            notes?: Array<{ id: string; state: string }>;
        };
        expect(shown.notes?.[0]).toMatchObject({ id: 'n1', state: 'todo' });

        await toolOf(tools, 'batch').execute({ action: 'reply', batch: '1', noteId: 'n1', reply: '改成 export.csv' });
        const note = store.batchOf('t1', '1')!.notes[0]!;
        expect(note.state).toBe('check');
        expect(note.reply).toBe('改成 export.csv');
    });

    it('close：取消这批（成员留在批上不动）；之后再开拿批号 2；restore 重新打开且成员原样', async () => {
        const { store, tools, add, taskId, createBatch } = setup();
        await createBatch('一批');
        const [u1] = await add(['A'], '1');
        const closed = (await toolOf(tools, 'batch').execute({ action: 'close', batch: '1' })) as {
            status: string;
            next?: string;
        };
        expect(closed.status).toBe('closed');
        expect(closed.next).toContain('取消');
        expect(store.requirementOf(taskId, u1!)?.status).toBe('open');
        // 成员留在批上（不挪去收件箱）—— 恢复后原样还在
        const batch1 = store.listBatches(taskId).find((batch) => batch.id === '1');
        expect(batch1?.status).toBe('closed');
        expect(batch1?.requirements).toEqual([u1]);

        // 取消不建收件箱批 → 下一批是 2
        const second = await createBatch('第二批');
        expect(second.id).toBe('2');

        const restored = (await toolOf(tools, 'batch').execute({ action: 'restore', batch: '1' })) as { status: string };
        // 需求还是 open → 派生状态回到 in_progress
        expect(restored.status).toBe('in_progress');
        const again = store.listBatches(taskId).find((batch) => batch.id === '1');
        expect(again?.status).toBe('in_progress');
        expect(again?.requirements).toEqual([u1]);
    });

    it('没有 batch 参数时 update / reply / close 报错（没有「当前批」了）', async () => {
        const { tools } = setup();
        for (const action of ['update', 'reply', 'close']) {
            await expect(toolOf(tools, 'batch').execute({ action, noteId: 'n1', reply: 'x' })).rejects.toThrow(
                /要给 batch/,
            );
        }
    });
});
