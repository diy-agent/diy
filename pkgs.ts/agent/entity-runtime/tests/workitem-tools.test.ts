// workitem-tools.test.ts —— 任务「WorkItem」的 agent 工具（2026-12-16 改名 `workitem_*`，多值操作）。
//
// 用户 2026-12-16 裁（批次为中心）：
//   · `workitem_*` → `workitem_*`（`workitem_upsert` 合并 add/update，一次多条）；
//   · WorkItem必属某一批；2026-12-20 用户裁：**不再自动建批** —— 新建WorkItem必须给 `batch`（先 batch create）；
//   · 状态三态：open（没做完）/ done（**bot 标注完成**）/ closed（**人验收**，bot 不能标）。
//
// 只测工具层契约：id 分配、字段边界、状态推进、事件落点。board 推导在 `workItems.test.ts`。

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
    dir = await mkdtemp(join(tmpdir(), 'diy2-workItems-'));
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

/** 一个挂在上面的任务房间工具集（taskId = 任务房间 id） */
function setup(taskId = 't1', extra: { sourceOf?: () => string | undefined } = {}) {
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
    const tools = buildWorkTools({ workItems: { store, taskId, ...extra } });
    /** 建一批（2026-12-20 起建批与WorkItem分开）并返回批号 */
    const createBatch = async (title = '一批'): Promise<string> => {
        const out = (await toolOf(tools, 'batch').execute({ action: 'create', title })) as { id: string };
        return out.id;
    };
    return { store, tools, createBatch };
}

describe('workitem 工具面', () => {
    it('没有 workItems 落点就没有WorkItem工具（非任务房间）', async () => {
        const tools = buildChatTools({ cwd: dir, shell: false });
        expect(tools['workitem_upsert']).toBeUndefined();
        expect(tools['workitem_list']).toBeUndefined();
        expect(tools['batch']).toBeUndefined();
    });

    it('工具面：workitem_upsert / get / list / drop + batch（没有 link / 排期这类工具）', async () => {
        const { tools } = setup();
        const names = Object.keys(tools).filter((name) => name.startsWith('workitem_') || name === 'batch');
        expect(names.sort()).toEqual([
            'batch',
            'workitem_drop',
            'workitem_get',
            'workitem_list',
            'workitem_upsert',
        ]);
    });

    it('workitem_upsert：一次落多条进指定批；**不给 batch 新建直接报错**（不再自动建批）', async () => {
        const { store, tools, createBatch } = setup();
        await expect(toolOf(tools, 'workitem_upsert').execute({ items: [{ workitem: '没批' }] })).rejects.toThrow(
            /新建WorkItem要给 batch/,
        );
        expect(store.listBatches('t1')).toHaveLength(0);

        const batchId = await createBatch('同批');
        const out = (await toolOf(tools, 'workitem_upsert').execute({
            batch: batchId,
            items: [{ workitem: '同批第一条' }, { workitem: '同批第二条' }],
        })) as {
            items: Array<{ id: string; number: number; status: string; batch: string | null }>;
            batchId?: string;
        };
        expect(out.items.map((item) => [item.id, item.number, item.status])).toEqual([
            ['u1', 1, 'open'],
            ['u2', 2, 'open'],
        ]);
        expect(out.batchId).toBe(batchId);
        // 所有WorkItem都进了这一批
        expect(out.items.every((item) => item.batch === batchId)).toBe(true);
        expect(store.batchOf('t1', batchId)?.workItems).toEqual(['u1', 'u2']);
    });

    it('workitem_upsert 带 batch：把新WorkItem加进那一批；不存在的批报错', async () => {
        const { store, tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'workitem_upsert').execute({ batch: batchId, items: [{ workitem: 'A' }] });
        const out = (await toolOf(tools, 'workitem_upsert').execute({
            batch: batchId,
            items: [{ workitem: 'B' }],
        })) as { items: Array<{ id: string; batch: string | null }> };
        expect(out.items[0]).toMatchObject({ id: 'u2', batch: batchId });
        expect(store.batchOf('t1', batchId)?.workItems).toEqual(['u1', 'u2']);
        await expect(
            toolOf(tools, 'workitem_upsert').execute({ batch: '99', items: [{ workitem: 'C' }] }),
        ).rejects.toThrow(/批次不存在/);
    });

    it('workitem_upsert 改已有：workitem 改口径 / status 标 done（可省 batch）；不能标 closed', async () => {
        const { store, tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'workitem_upsert').execute({ batch: batchId, items: [{ workitem: '旧口径' }] });
        const changed = (await toolOf(tools, 'workitem_upsert').execute({
            items: [{ id: 'u1', workitem: '新口径' }],
        })) as { items: Array<{ id: string; workitem: string; status: string }> };
        expect(changed.items[0]).toMatchObject({ id: 'u1', workitem: '新口径', status: 'open' });

        const done = (await toolOf(tools, 'workitem_upsert').execute({
            items: [{ id: 'u1', status: 'done' }],
        })) as { items: Array<{ id: string; status: string }> };
        expect(done.items[0]?.status).toBe('done');
        expect(store.workItemOf('t1', 'u1')?.status).toBe('done');
        // 标 done 之后批的派生状态变成待验收
        expect(store.batchOf('t1', batchId)?.status).toBe('awaiting_accept');

        await expect(
            toolOf(tools, 'workitem_upsert').execute({ items: [{ id: 'u1', status: 'closed' }] }),
        ).rejects.toThrow(/验收|closed/);
    });

    it('workitem_upsert 的 items 里没有 plan / todos / owner 这些格子（批级内容不写WorkItem上）', async () => {
        const { tools } = setup();
        const upsert = toolOf(tools, 'workitem_upsert') as unknown as {
            inputSchema: { shape: { items: { element: { shape: Record<string, unknown> } }; batch: unknown } };
        };
        expect(Object.keys(upsert.inputSchema.shape)).toEqual(['batch', 'items']);
        expect(Object.keys(upsert.inputSchema.shape.items.element.shape).sort()).toEqual([
            'id',
            'status',
            'workitem',
        ]);
        for (const dead of ['plan', 'todos', 'owner', 'accept', 'parent', 'note', 'progress']) {
            expect(Object.keys(upsert.inputSchema.shape.items.element.shape)).not.toContain(dead);
        }
    });

    it('自动盖「来自哪句话」（宿主给的触发消息），模型不用也不能填', async () => {
        const { tools, createBatch } = setup('t1', { sourceOf: () => 'u-mwwtvgiy-7' });
        const batchId = await createBatch('一批');
        await toolOf(tools, 'workitem_upsert').execute({ batch: batchId, items: [{ workitem: '导出可用' }] });
        const got = (await toolOf(tools, 'workitem_get').execute({ ids: ['u1'] })) as {
            items: Array<{ source?: string }>;
        };
        expect(got.items[0]?.source).toBe('u-mwwtvgiy-7');
    });

    it('workitem_get：一次多条 / 按批取整批（带批摘要）', async () => {
        const { tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'workitem_upsert').execute({
            batch: batchId,
            items: [{ workitem: 'A' }, { workitem: 'B' }],
        });
        const byIds = (await toolOf(tools, 'workitem_get').execute({ ids: ['u1', 'u2'] })) as {
            items: Array<{ id: string; batch: string | null }>;
        };
        expect(byIds.items.map((item) => item.id)).toEqual(['u1', 'u2']);
        expect(byIds.items[0]?.batch).toBe(batchId);

        const byBatch = (await toolOf(tools, 'workitem_get').execute({ batch: batchId })) as {
            items: Array<{ id: string }>;
            batch: { id: string; status: string };
        };
        expect(byBatch.items.map((item) => item.id)).toEqual(['u1', 'u2']);
        expect(byBatch.batch).toMatchObject({ id: batchId, status: 'in_progress' });

        await expect(toolOf(tools, 'workitem_get').execute({})).rejects.toThrow(/ids 或 batch/);
        await expect(toolOf(tools, 'workitem_get').execute({ ids: ['nope'] })).rejects.toThrow(/WorkItem不存在/);
    });

    it('workitem_list：全账本 / 按批 / 按状态，带 counts', async () => {
        const { tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'workitem_upsert').execute({
            batch: batchId,
            items: [{ workitem: 'A' }, { workitem: 'B' }],
        });
        await toolOf(tools, 'workitem_upsert').execute({ items: [{ id: 'u1', status: 'done' }] });
        const all = (await toolOf(tools, 'workitem_list').execute({})) as {
            items: Array<{ id: string; status: string }>;
            counts: { open: number; done: number; closed: number };
        };
        expect(all.items).toHaveLength(2);
        expect(all.counts).toEqual({ open: 1, done: 1, closed: 0 });
        const done = (await toolOf(tools, 'workitem_list').execute({ status: 'done' })) as {
            items: Array<{ id: string }>;
        };
        expect(done.items.map((item) => item.id)).toEqual(['u1']);
    });

    it('workitem_drop：一次多条真删、从所在批移走，并落 journal（原因留痕）', async () => {
        const { store, tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'workitem_upsert').execute({
            batch: batchId,
            items: [{ workitem: 'A' }, { workitem: 'B' }, { workitem: 'C' }],
        });
        const dropped = (await toolOf(tools, 'workitem_drop').execute({
            ids: ['u1', 'u3'],
            reason: '这两条不需要了',
        })) as { dropped: string[] };
        expect(dropped.dropped).toEqual(['u1', 'u3']);
        expect(store.listWorkItems('t1').map((workitem) => workitem.id)).toEqual(['u2']);
        expect(store.batchOf('t1', batchId)?.workItems).toEqual(['u2']);
        const entry = store.journalOf('t1', 24).find((line) => line.text.includes('取消WorkItem'));
        expect(entry?.text).toContain('这两条不需要了');
    });
});

describe('帮助文字', () => {
    it('workitem_upsert 与 batch 都写着同一段用法（两处共用一段，不各写一遍）', async () => {
        const { tools } = setup();
        const upsert = toolOf(tools, 'workitem_upsert').description ?? '';
        const batch = toolOf(tools, 'batch').description ?? '';
        for (const text of [upsert, batch]) {
            expect(text).toContain('账本怎么用（批次为中心）');
            expect(text).toContain('workitem_upsert');
            expect(text).toContain('batch({ action: "create"');
        }
    });

    it('工具描述里不出现已退役的入口（workitem_focus / 单条焦点 / workitem_history / workItems.raw / workitem_update / workitem_add）', async () => {
        const { tools } = setup();
        const all = Object.values(tools)
            .map((item) => (item as unknown as { description?: string }).description ?? '')
            .join('\n');
        for (const gone of [
            'workitem_focus',
            'workitem_history',
            'workItems.raw',
            '单条焦点',
            'workitem_update',
            'workitem_add',
        ]) {
            expect(all).not.toContain(gone);
        }
    });
});

describe('workitem 号分配要对齐库里已有的号（防覆盖）', () => {
    it('库里有旧号（迁移来的 25）而计数器没走过时：新号 26，不撞已有效 id、不覆盖旧条', async () => {
        const { store } = setup('t-align');
        // 模拟迁移：老号直接落库，不走计数器（计数器还停在起点）
        store.db
            .prepare(
                'INSERT INTO work_items (task_id, id, number, workitem, status, seq, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
            )
            .run('t-align', 'u25', 25, '老WorkItem', 'open', 1, 1, 1);
        expect(
            store.db.prepare('SELECT next FROM work_counters WHERE scope = ?').get('workitemnum:t-align'),
        ).toBeUndefined();

        const created = store.saveWorkItem({ taskId: 't-align', workitem: '新WorkItem', status: 'open' });
        expect(created.number).toBe(26);
        expect(created.id).toBe('u26');
        expect(store.listWorkItems('t-align').map((r) => r.id)).toEqual(['u25', 'u26']);
        expect(store.workItemOf('t-align', 'u25')?.workitem).toBe('老WorkItem');
        // 再建一条继续 +1（没有被 MAX 卡住）
        expect(store.saveWorkItem({ taskId: 't-align', workitem: '再来一条', status: 'open' }).number).toBe(27);
    });

    it('计数器领先（删过号）时不回收：仍按计数器走', async () => {
        const { store } = setup('t-lead');
        store.saveWorkItem({ taskId: 't-lead', workitem: 'A', status: 'open' }); // #1
        store.saveWorkItem({ taskId: 't-lead', workitem: 'B', status: 'open' }); // #2
        const b = store.listWorkItems('t-lead').find((r) => r.number === 2);
        expect(b).toBeDefined();
        expect(store.removeWorkItem('t-lead', b?.id ?? '')).toBe(true);
        // 库里最大号是 1，计数器 next=3 → 下一条还是 3（2 不回收）
        expect(store.saveWorkItem({ taskId: 't-lead', workitem: 'C', status: 'open' }).number).toBe(3);
    });
});
