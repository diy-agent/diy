// requirement-tools.test.ts —— 任务「需求」的 agent 工具（2026-12-16 改名 `requirement_*`，多值操作）。
//
// 用户 2026-12-16 裁（批次为中心）：
//   · `requirement_*` → `requirement_*`（`requirement_upsert` 合并 add/update，一次多条）；
//   · 需求必属某一批；2026-12-20 用户裁：**不再自动建批** —— 新建需求必须给 `batch`（先 batch create）；
//   · 状态三态：open（没做完）/ done（**bot 标注完成**）/ closed（**人验收**，bot 不能标）。
//
// 只测工具层契约：id 分配、字段边界、状态推进、事件落点。board 推导在 `requirements.test.ts`。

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
    dir = await mkdtemp(join(tmpdir(), 'diy2-requirements-'));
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
        workspace: null,
        status: 'open',
        closedAt: null,
        modelKey: 'm',
    });
    const tools = buildWorkTools({ requirements: { store, taskId, ...extra } });
    /** 建一批（2026-12-20 起建批与需求分开）并返回批号 */
    const createBatch = async (title = '一批'): Promise<string> => {
        const out = (await toolOf(tools, 'batch').execute({ action: 'create', title })) as { id: string };
        return out.id;
    };
    return { store, tools, createBatch };
}

describe('requirement 工具面', () => {
    it('没有 requirements 落点就没有需求工具（非任务房间）', async () => {
        const tools = buildChatTools({ cwd: dir, shell: false });
        expect(tools['requirement_upsert']).toBeUndefined();
        expect(tools['requirement_list']).toBeUndefined();
        expect(tools['batch']).toBeUndefined();
    });

    it('工具面：requirement_upsert / get / list / drop + batch（没有 link / 排期这类工具）', async () => {
        const { tools } = setup();
        const names = Object.keys(tools).filter((name) => name.startsWith('requirement_') || name === 'batch');
        expect(names.sort()).toEqual([
            'batch',
            'requirement_drop',
            'requirement_get',
            'requirement_list',
            'requirement_upsert',
        ]);
    });

    it('requirement_upsert：一次落多条进指定批；**不给 batch 新建直接报错**（不再自动建批）', async () => {
        const { store, tools, createBatch } = setup();
        await expect(toolOf(tools, 'requirement_upsert').execute({ items: [{ requirement: '没批' }] })).rejects.toThrow(
            /新建需求要给 batch/,
        );
        expect(store.listBatches('t1')).toHaveLength(0);

        const batchId = await createBatch('同批');
        const out = (await toolOf(tools, 'requirement_upsert').execute({
            batch: batchId,
            items: [{ requirement: '同批第一条' }, { requirement: '同批第二条' }],
        })) as {
            items: Array<{ id: string; number: number; status: string; batch: string | null }>;
            batchId?: string;
        };
        expect(out.items.map((item) => [item.id, item.number, item.status])).toEqual([
            ['u1', 1, 'open'],
            ['u2', 2, 'open'],
        ]);
        expect(out.batchId).toBe(batchId);
        // 所有需求都进了这一批
        expect(out.items.every((item) => item.batch === batchId)).toBe(true);
        expect(store.batchOf('t1', batchId)?.requirements).toEqual(['u1', 'u2']);
    });

    it('requirement_upsert 带 batch：把新需求加进那一批；不存在的批报错', async () => {
        const { store, tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'requirement_upsert').execute({ batch: batchId, items: [{ requirement: 'A' }] });
        const out = (await toolOf(tools, 'requirement_upsert').execute({
            batch: batchId,
            items: [{ requirement: 'B' }],
        })) as { items: Array<{ id: string; batch: string | null }> };
        expect(out.items[0]).toMatchObject({ id: 'u2', batch: batchId });
        expect(store.batchOf('t1', batchId)?.requirements).toEqual(['u1', 'u2']);
        await expect(
            toolOf(tools, 'requirement_upsert').execute({ batch: '99', items: [{ requirement: 'C' }] }),
        ).rejects.toThrow(/批次不存在/);
    });

    it('requirement_upsert 改已有：requirement 改口径 / status 标 done（可省 batch）；不能标 closed', async () => {
        const { store, tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'requirement_upsert').execute({ batch: batchId, items: [{ requirement: '旧口径' }] });
        const changed = (await toolOf(tools, 'requirement_upsert').execute({
            items: [{ id: 'u1', requirement: '新口径' }],
        })) as { items: Array<{ id: string; requirement: string; status: string }> };
        expect(changed.items[0]).toMatchObject({ id: 'u1', requirement: '新口径', status: 'open' });

        const done = (await toolOf(tools, 'requirement_upsert').execute({
            items: [{ id: 'u1', status: 'done' }],
        })) as { items: Array<{ id: string; status: string }> };
        expect(done.items[0]?.status).toBe('done');
        expect(store.requirementOf('t1', 'u1')?.status).toBe('done');
        // 标 done 之后批的派生状态变成待验收
        expect(store.batchOf('t1', batchId)?.status).toBe('awaiting_accept');

        await expect(
            toolOf(tools, 'requirement_upsert').execute({ items: [{ id: 'u1', status: 'closed' }] }),
        ).rejects.toThrow(/验收|closed/);
    });

    it('requirement_upsert 的 items 里没有 plan / todos / owner 这些格子（批级内容不写需求上）', async () => {
        const { tools } = setup();
        const upsert = toolOf(tools, 'requirement_upsert') as unknown as {
            inputSchema: { shape: { items: { element: { shape: Record<string, unknown> } }; batch: unknown } };
        };
        expect(Object.keys(upsert.inputSchema.shape)).toEqual(['batch', 'items']);
        expect(Object.keys(upsert.inputSchema.shape.items.element.shape).sort()).toEqual([
            'id',
            'requirement',
            'status',
        ]);
        for (const dead of ['plan', 'todos', 'owner', 'accept', 'parent', 'note', 'progress']) {
            expect(Object.keys(upsert.inputSchema.shape.items.element.shape)).not.toContain(dead);
        }
    });

    it('自动盖「来自哪句话」（宿主给的触发消息），模型不用也不能填', async () => {
        const { tools, createBatch } = setup('t1', { sourceOf: () => 'u-mwwtvgiy-7' });
        const batchId = await createBatch('一批');
        await toolOf(tools, 'requirement_upsert').execute({ batch: batchId, items: [{ requirement: '导出可用' }] });
        const got = (await toolOf(tools, 'requirement_get').execute({ ids: ['u1'] })) as {
            items: Array<{ source?: string }>;
        };
        expect(got.items[0]?.source).toBe('u-mwwtvgiy-7');
    });

    it('requirement_get：一次多条 / 按批取整批（带批摘要）', async () => {
        const { tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'requirement_upsert').execute({
            batch: batchId,
            items: [{ requirement: 'A' }, { requirement: 'B' }],
        });
        const byIds = (await toolOf(tools, 'requirement_get').execute({ ids: ['u1', 'u2'] })) as {
            items: Array<{ id: string; batch: string | null }>;
        };
        expect(byIds.items.map((item) => item.id)).toEqual(['u1', 'u2']);
        expect(byIds.items[0]?.batch).toBe(batchId);

        const byBatch = (await toolOf(tools, 'requirement_get').execute({ batch: batchId })) as {
            items: Array<{ id: string }>;
            batch: { id: string; status: string };
        };
        expect(byBatch.items.map((item) => item.id)).toEqual(['u1', 'u2']);
        expect(byBatch.batch).toMatchObject({ id: batchId, status: 'in_progress' });

        await expect(toolOf(tools, 'requirement_get').execute({})).rejects.toThrow(/ids 或 batch/);
        await expect(toolOf(tools, 'requirement_get').execute({ ids: ['nope'] })).rejects.toThrow(/需求不存在/);
    });

    it('requirement_list：全账本 / 按批 / 按状态，带 counts', async () => {
        const { tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'requirement_upsert').execute({
            batch: batchId,
            items: [{ requirement: 'A' }, { requirement: 'B' }],
        });
        await toolOf(tools, 'requirement_upsert').execute({ items: [{ id: 'u1', status: 'done' }] });
        const all = (await toolOf(tools, 'requirement_list').execute({})) as {
            items: Array<{ id: string; status: string }>;
            counts: { open: number; done: number; closed: number };
        };
        expect(all.items).toHaveLength(2);
        expect(all.counts).toEqual({ open: 1, done: 1, closed: 0 });
        const done = (await toolOf(tools, 'requirement_list').execute({ status: 'done' })) as {
            items: Array<{ id: string }>;
        };
        expect(done.items.map((item) => item.id)).toEqual(['u1']);
    });

    it('requirement_drop：一次多条真删、从所在批移走，并落 journal（原因留痕）', async () => {
        const { store, tools, createBatch } = setup();
        const batchId = await createBatch('一批');
        await toolOf(tools, 'requirement_upsert').execute({
            batch: batchId,
            items: [{ requirement: 'A' }, { requirement: 'B' }, { requirement: 'C' }],
        });
        const dropped = (await toolOf(tools, 'requirement_drop').execute({
            ids: ['u1', 'u3'],
            reason: '这两条不需要了',
        })) as { dropped: string[] };
        expect(dropped.dropped).toEqual(['u1', 'u3']);
        expect(store.listRequirements('t1').map((requirement) => requirement.id)).toEqual(['u2']);
        expect(store.batchOf('t1', batchId)?.requirements).toEqual(['u2']);
        const entry = store.journalOf('t1', 24).find((line) => line.text.includes('取消需求'));
        expect(entry?.text).toContain('这两条不需要了');
    });
});

describe('帮助文字', () => {
    it('requirement_upsert 与 batch 都写着同一段用法（两处共用一段，不各写一遍）', async () => {
        const { tools } = setup();
        const upsert = toolOf(tools, 'requirement_upsert').description ?? '';
        const batch = toolOf(tools, 'batch').description ?? '';
        for (const text of [upsert, batch]) {
            expect(text).toContain('账本怎么用（批次为中心）');
            expect(text).toContain('requirement_upsert');
            expect(text).toContain('batch({ action: "create"');
        }
    });

    it('工具描述里不出现已退役的入口（requirement_focus / 单条焦点 / requirement_history / requirements.raw / requirement_update / requirement_add）', async () => {
        const { tools } = setup();
        const all = Object.values(tools)
            .map((item) => (item as unknown as { description?: string }).description ?? '')
            .join('\n');
        for (const gone of [
            'requirement_focus',
            'requirement_history',
            'requirements.raw',
            '单条焦点',
            'requirement_update',
            'requirement_add',
        ]) {
            expect(all).not.toContain(gone);
        }
    });
});

describe('requirement 号分配要对齐库里已有的号（防覆盖）', () => {
    it('库里有旧号（迁移来的 25）而计数器没走过时：新号 26，不撞已有效 id、不覆盖旧条', async () => {
        const { store } = setup('t-align');
        // 模拟迁移：老号直接落库，不走计数器（计数器还停在起点）
        store.db
            .prepare(
                'INSERT INTO work_requirements (task_id, id, number, requirement, status, seq, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
            )
            .run('t-align', 'u25', 25, '老需求', 'open', 1, 1, 1);
        expect(
            store.db.prepare('SELECT next FROM work_counters WHERE scope = ?').get('requirementnum:t-align'),
        ).toBeUndefined();

        const created = store.saveRequirement({ taskId: 't-align', requirement: '新需求', status: 'open' });
        expect(created.number).toBe(26);
        expect(created.id).toBe('u26');
        expect(store.listRequirements('t-align').map((r) => r.id)).toEqual(['u25', 'u26']);
        expect(store.requirementOf('t-align', 'u25')?.requirement).toBe('老需求');
        // 再建一条继续 +1（没有被 MAX 卡住）
        expect(store.saveRequirement({ taskId: 't-align', requirement: '再来一条', status: 'open' }).number).toBe(27);
    });

    it('计数器领先（删过号）时不回收：仍按计数器走', async () => {
        const { store } = setup('t-lead');
        store.saveRequirement({ taskId: 't-lead', requirement: 'A', status: 'open' }); // #1
        store.saveRequirement({ taskId: 't-lead', requirement: 'B', status: 'open' }); // #2
        const b = store.listRequirements('t-lead').find((r) => r.number === 2);
        expect(b).toBeDefined();
        expect(store.removeRequirement('t-lead', b?.id ?? '')).toBe(true);
        // 库里最大号是 1，计数器 next=3 → 下一条还是 3（2 不回收）
        expect(store.saveRequirement({ taskId: 't-lead', requirement: 'C', status: 'open' }).number).toBe(3);
    });
});
