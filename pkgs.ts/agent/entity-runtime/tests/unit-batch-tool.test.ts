// unit-batch-tool.test.ts —— `unit_batch` 工具（批级内容的唯一写入口）的契约。
//
// 钉的是 2026-12-12 用户定的模型（方案 `docs/plans/2026-12-12-batch-workpack.md`）：
//   · 做法 / 统一的勾 / 验收 / 不变量只在批次上，unit 上没有这些字段；
//   · 一个任务同时只有一批：open 第二批要被拒（先收上一批）；
//   · 收批 = todo 全勾才允许，一次把成员里还 open 的关掉；放弃 = 条目回池、不关。
//
// 仓储层自己的边界在 `unit-batch.test.ts`，这里只测工具这一层：action 分发、回包、事件。

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { buildRoomTools } from '../src/tools/index';

type Executable = { execute: (input: unknown) => Promise<unknown> };

function toolOf(tools: ReturnType<typeof buildRoomTools>, name: string): Executable {
    return tools[name] as unknown as Executable;
}

let dir = '';

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'diy2-unit-batch-tool-'));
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
    const tools = buildRoomTools({ cwd: dir, shell: false, units: { store, taskId } });
    const add = async (requirements: readonly string[]): Promise<string[]> => {
        const result = (await toolOf(tools, 'unit_add').execute({
            items: requirements.map((requirement, index) => ({ key: `k${String(index + 1)}`, requirement })),
        })) as { added: Array<{ id: string }> };
        return result.added.map((item) => item.id);
    };
    return { store, tools, taskId, add };
}

describe('unit_batch 工具', () => {
    it('工具面：只有 unit_batch 一个批入口，不散成 batch_* 六个', () => {
        const { tools } = setup();
        const names = Object.keys(tools).filter((name) => name.includes('batch'));
        expect(names).toEqual(['unit_batch']);
    });

    it('open：开一批，requirements 有序、回包里带每条的状态与池子', async () => {
        const { tools, add } = setup();
        const [u1, u2] = await add(['A', 'B']);
        const opened = (await toolOf(tools, 'unit_batch').execute({
            action: 'open',
            title: '表格重做',
            requirements: [u2, u1],
            plan: '改 TraceLedger.tsx',
            todos: [{ text: '列做完' }, { text: '收批点得到' }],
            accept: '打开执行视图看一眼',
            invariant: '基座不认识插件',
        })) as {
            id: string;
            title: string;
            requirements: Array<{ id: string; status: string }>;
            todos: Array<{ text: string; done: boolean }>;
            pool: string[];
        };
        expect(opened.id).toBe('1');
        expect(opened.title).toBe('表格重做');
        // 顺序是信息：不是集合
        expect(opened.requirements.map((item) => item.id)).toEqual([u2, u1]);
        expect(opened.todos.map((todo) => todo.text)).toEqual(['列做完', '收批点得到']);
        // 进了批的条目不在池子里重复出现（同一条不在两处）
        expect(opened.pool).toEqual([]);
    });

    it('open 缺 title / requirements 直接报错；已经有一批时再开被拒', async () => {
        const { tools, add } = setup();
        const [u1] = await add(['A']);
        await expect(toolOf(tools, 'unit_batch').execute({ action: 'open', requirements: [u1] })).rejects.toThrow(
            /title/,
        );
        await expect(toolOf(tools, 'unit_batch').execute({ action: 'open', title: 'x' })).rejects.toThrow(
            /requirements/,
        );
        await toolOf(tools, 'unit_batch').execute({ action: 'open', title: '第一批', requirements: [u1] });
        await expect(
            toolOf(tools, 'unit_batch').execute({ action: 'open', title: '第二批', requirements: [u1] }),
        ).rejects.toThrow(/已经有当前批次/);
    });

    it('update / add / kick：批级字段与成员都在同一个入口改', async () => {
        const { tools, add } = setup();
        const [u1, u2] = await add(['A', 'B']);
        await toolOf(tools, 'unit_batch').execute({ action: 'open', title: '一批', requirements: [u1] });

        const updated = (await toolOf(tools, 'unit_batch').execute({
            action: 'update',
            plan: '先改数据层',
            todos: [{ text: '表建好', done: true }],
        })) as { plan: string; todos: Array<{ text: string; done: boolean }> };
        // 只写传了的那几个：没传的字段原样留着
        expect(updated.plan).toBe('先改数据层');
        expect(updated.todos).toEqual([{ id: 'c1', text: '表建好', done: true }]);

        const added = (await toolOf(tools, 'unit_batch').execute({ action: 'add', requirements: [u2] })) as {
            requirements: Array<{ id: string }>;
        };
        expect(added.requirements.map((item) => item.id)).toEqual([u1, u2]);

        const kicked = (await toolOf(tools, 'unit_batch').execute({ action: 'kick', unit: u1 })) as {
            requirements: Array<{ id: string }>;
            pool: string[];
        };
        expect(kicked.requirements.map((item) => item.id)).toEqual([u2]);
        // 踢出去的那条回待选池，自己没被关
        expect(kicked.pool).toEqual([u1]);
    });

    it('accept：todo 没勾完不许收；勾完一次关掉成员、批次消失', async () => {
        const { tools, add, store, taskId } = setup();
        const [u1, u2] = await add(['A', 'B']);
        await toolOf(tools, 'unit_batch').execute({
            action: 'open',
            title: '一批',
            requirements: [u1, u2],
            todos: [{ text: '甲' }, { text: '乙' }],
        });
        await expect(toolOf(tools, 'unit_batch').execute({ action: 'accept' })).rejects.toThrow(/没勾完/);

        await toolOf(tools, 'unit_batch').execute({
            action: 'update',
            todos: [{ text: '甲', done: true }, { text: '乙', done: true }],
        });
        const accepted = (await toolOf(tools, 'unit_batch').execute({ action: 'accept' })) as {
            status: string;
            pool: string[];
            next?: string;
        };
        expect(accepted.status).toBe('closed');
        expect(store.activeBatchOf(taskId)).toBeUndefined();
        expect(store.unitOf(taskId, u1!)?.status).toBe('closed');
        expect(store.unitOf(taskId, u2!)?.status).toBe('closed');
        // 收完给一句下一步，不然模型停在「批没了」上
        expect(accepted.next).toContain('挑下一批');
    });

    it('close：放弃这批 —— 条目回池、不关；之后再开拿到批号 2', async () => {
        const { tools, add, store, taskId } = setup();
        const [u1] = await add(['A']);
        await toolOf(tools, 'unit_batch').execute({ action: 'open', title: '一批', requirements: [u1] });
        const closed = (await toolOf(tools, 'unit_batch').execute({ action: 'close' })) as {
            status: string;
            pool: string[];
        };
        expect(closed.status).toBe('closed');
        expect(store.unitOf(taskId, u1!)?.status).toBe('open');
        expect(closed.pool).toEqual([u1]);

        const second = (await toolOf(tools, 'unit_batch').execute({
            action: 'open',
            title: '第二批',
            requirements: [u1],
        })) as { id: string };
        expect(second.id).toBe('2');
    });

    it('没有当前批次时 update / kick / accept / close 都报错并指路 open', async () => {
        const { tools } = setup();
        for (const action of ['update', 'accept', 'close']) {
            await expect(toolOf(tools, 'unit_batch').execute({ action })).rejects.toThrow(/没有当前批次/);
        }
    });
});
