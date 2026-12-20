// requirement-batch-tool.test.ts —— `batch` 工具（批次唯一写入口）的契约（2026-12-16 批次为中心）。
//
// 用户 2026-12-16 裁：
//   · 批三态 prep（准备，可多条）→ active（进行中，同时只能一条）→ closed（已收）；
//   · **验收是人点的**：bot 工具里没有 `accept`（`batch` 的 action 只有 create/update/start/reply/close/restore）；
//   · plan / todos / memo 是 bot 的内部记录；
//   · 取消（close）=(prep/active 都能取消) 成员留在批上不动；restore = 恢复取消的批。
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
        summary: '',
        body: '',
        projectId: TEST_PROJECT_ID,
        workspace: null,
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
    return { store, tools, taskId, add };
}

describe('batch 工具', () => {
    it('没有 accept 动作：验收是人点的（工具 schema 里不存在）', () => {
        const { tools } = setup();
        const batch = toolOf(tools, 'batch') as unknown as {
            inputSchema: { shape: { action: { options: string[] } } };
        };
        expect(batch.inputSchema.shape.action.options.sort()).toEqual([
            'close',
            'create',
            'reply',
            'restore',
            'start',
            'update',
        ]);
        const names = Object.keys(tools).filter((name) => name.includes('batch'));
        expect(names).toEqual(['batch']);
    });

    it('create：默认准备批 prep；给了 status active 才能成为当前批（第二条 active 被拒）', async () => {
        const { tools, store, taskId } = setup();
        const created = (await toolOf(tools, 'batch').execute({ action: 'create', title: '准备做' })) as {
            id: string;
            status: string;
        };
        expect(created).toMatchObject({ id: '1', status: 'prep' });
        expect(store.activeBatchOf(taskId)).toBeUndefined();

        const active = (await toolOf(tools, 'batch').execute({
            action: 'create',
            title: '开始做',
            status: 'active',
        })) as { id: string; status: string };
        expect(active).toMatchObject({ id: '2', status: 'active' });
        await expect(
            toolOf(tools, 'batch').execute({ action: 'create', title: '再来一批', status: 'active' }),
        ).rejects.toThrow(/已经有当前批次/);
    });

    it('create 缺 title 报错；update 只写传了的字段（plan / todos / memo / git）', async () => {
        const { tools } = setup();
        await expect(toolOf(tools, 'batch').execute({ action: 'create' })).rejects.toThrow(/title/);

        await toolOf(tools, 'batch').execute({ action: 'create', title: '一批', status: 'active' });
        const updated = (await toolOf(tools, 'batch').execute({
            action: 'update',
            plan: '先改数据层',
            todos: [{ text: '表建好', done: true }, { text: '迁移跑通' }],
            memo: '卡在迁移 117',
            git: { worktree: '/tmp/wt' },
        })) as {
            plan: string;
            todos: Array<{ text: string; done: boolean }>;
            memo: string;
            git: { worktree: string };
        };
        expect(updated.plan).toBe('先改数据层');
        expect(updated.todos.map((todo) => [todo.text, todo.done])).toEqual([
            ['表建好', true],
            ['迁移跑通', false],
        ]);
        expect(updated.memo).toBe('卡在迁移 117');
        expect(updated.git.worktree).toBe('/tmp/wt');

        // 只改 memo：别的字段原样留着
        const memoOnly = (await toolOf(tools, 'batch').execute({ action: 'update', memo: '更新了' })) as {
            plan: string;
            memo: string;
        };
        expect(memoOnly.plan).toBe('先改数据层');
        expect(memoOnly.memo).toBe('更新了');
    });

    it('start：把准备批改成进行中；没有 active 批时 update / start 报错', async () => {
        const { tools, store, taskId } = setup();
        await expect(toolOf(tools, 'batch').execute({ action: 'start' })).rejects.toThrow(/没有进行中的批/);

        const created = (await toolOf(tools, 'batch').execute({ action: 'create', title: '准备批' })) as { id: string };
        const started = (await toolOf(tools, 'batch').execute({ action: 'start', batch: created.id })) as {
            status: string;
        };
        expect(started.status).toBe('active');
        expect(store.activeBatchOf(taskId)?.id).toBe(created.id);
    });

    it('requirement_upsert 自动开的准备批可以 start，之后把需求标 done 就能验收（人点）', async () => {
        const { store, tools, add, taskId } = setup();
        const [u1, u2] = await add(['A', 'B']);
        expect(store.batchOf(taskId, '1')?.status).toBe('prep');
        await toolOf(tools, 'batch').execute({ action: 'start', batch: '1' });

        // bot 标 done
        await toolOf(tools, 'requirement_upsert').execute({
            items: [
                { id: u1!, status: 'done' },
                { id: u2!, status: 'done' },
            ],
        });
        // 人的验收动作（工具面没有 accept，走 store 模拟 RPC）
        const accepted = store.acceptBatch(taskId);
        expect(accepted.closed.sort()).toEqual([u1, u2].sort());
        expect(store.activeBatchOf(taskId)).toBeUndefined();
    });

    it('reply：bot 给人写的批注盖章（todo → check）；没收掉会挡验收', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'requirement_upsert').execute({ items: [{ requirement: 'A' }] });
        await toolOf(tools, 'batch').execute({ action: 'start', batch: '1' });
        store.annotateBatchNote('t1', '文件名不对');

        const shown = (await toolOf(tools, 'batch').execute({ action: 'update', memo: '看到了' })) as {
            notes?: Array<{ id: string; state: string }>;
        };
        expect(shown.notes?.[0]).toMatchObject({ id: 'n1', state: 'todo' });

        await toolOf(tools, 'batch').execute({ action: 'reply', noteId: 'n1', reply: '改成 export.csv' });
        const note = store.activeBatchOf('t1')!.notes[0]!;
        expect(note.state).toBe('check');
        expect(note.reply).toBe('改成 export.csv');
    });

    it('close：取消这批（成员留在批上不动）；之后再开拿批号 2；restore 恢复成准备批且成员原样', async () => {
        const { store, tools, add, taskId } = setup();
        const [u1] = await add(['A']);
        await toolOf(tools, 'batch').execute({ action: 'start', batch: '1' });
        const closed = (await toolOf(tools, 'batch').execute({ action: 'close' })) as {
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
        const second = (await toolOf(tools, 'batch').execute({ action: 'create', title: '第二批' })) as { id: string };
        expect(second.id).toBe('2');

        const restored = (await toolOf(tools, 'batch').execute({ action: 'restore', batch: '1' })) as { status: string };
        expect(restored.status).toBe('prep');
        const again = store.listBatches(taskId).find((batch) => batch.id === '1');
        expect(again?.status).toBe('prep');
        expect(again?.requirements).toEqual([u1]);
    });

    it('没有当前批次时 update / reply / close 报错并指路 start', async () => {
        const { tools } = setup();
        for (const action of ['update', 'reply', 'close']) {
            await expect(toolOf(tools, 'batch').execute({ action, noteId: 'n1', reply: 'x' })).rejects.toThrow(
                /没有进行中的批|没有当前批次/,
            );
        }
    });
});
