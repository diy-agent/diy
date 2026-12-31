// workitem-tools.test.ts —— 任务「WorkItem」的 agent 工具（2026-12-28 批退役后：WorkItem 直接挂 Work）。
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { buildChatTools } from '../../chat-tools/src/index';
import { buildWorkTools } from '../../work-tools/src/index';

type Executable = { execute: (input: unknown) => Promise<unknown>; description?: string };

function toolOf(tools: ReturnType<typeof buildWorkTools>, name: string): Executable {
    return tools[name] as unknown as Executable;
}

let dir = '';

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'diy-workItems-'));
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

function setup(workId = 't1', extra: { sourceOf?: () => string | undefined } = {}) {
    const store = openTestStore(':memory:');
    store.saveWork({
        id: workId,
        title: '任务',
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
    });
    const workIdOf = (input: unknown): string => {
        const workId = typeof input === 'string' ? input.trim() : '';
        if (workId === '') throw new Error('workId 必填：传 vars.works 条目里的 id（没有默认 Work）');
        return workId;
    };
    const tools = buildWorkTools({ workItems: { store, workIdOf, ...extra } });
    return { store, tools };
}

describe('workitem 工具面', () => {
    it('没有 workItems 落点就没有WorkItem工具（非任务房间）', () => {
        const tools = buildChatTools({ cwd: dir, shell: false });
        expect(tools['workitem_upsert']).toBeUndefined();
        expect(tools['workitem_list']).toBeUndefined();
        expect(tools['flow_move']).toBeUndefined();
    });

    it('工具面：workitem_upsert / get / list / drop / flow_move（没有 batch / link / 排期这类工具）', () => {
        const { tools } = setup();
        const names = Object.keys(tools)
            .filter((name) => name.startsWith('workitem_') || name === 'flow_move' || name === 'batch')
            .sort();
        expect(names).toEqual([
            'flow_move',
            'workitem_drop',
            'workitem_get',
            'workitem_list',
            'workitem_move',
            'workitem_upsert',
        ]);
    });

    it('workId 必填：不传 / 传空 → 可读错误（没有默认 / 聚焦 Work）', async () => {
        const { store, tools } = setup();
        await expect(
            toolOf(tools, 'workitem_upsert').execute({ workId: '  ', items: [{ workitem: '不该落下' }] }),
        ).rejects.toThrow(/workId 必填/);
        await expect(toolOf(tools, 'workitem_list').execute({ workId: '' })).rejects.toThrow(/workId 必填/);
        expect(store.listWorkItems('t1')).toHaveLength(0);
    });

    it('workitem_upsert：一次落多条（直接挂 Work，没有 batch 参数）', async () => {
        const { store, tools } = setup();
        const out = (await toolOf(tools, 'workitem_upsert').execute({ workId: 't1',
            items: [{ workitem: '第一条', priority: 'P2' }, { workitem: '第二条', priority: 'P3' }],
        })) as { items: Array<{ id: string; number: number; status: string }> };
        expect(out.items.map((item) => [item.id, item.number, item.status])).toEqual([
            ['u1', 1, 'open'],
            ['u2', 2, 'open'],
        ]);
        expect(store.listWorkItems('t1')).toHaveLength(2);
    });

    it('workitem_upsert 改已有：workitem 改口径 / status 标 done；不能标 closed', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ workitem: '旧口径', priority: 'P2' }] });
        const changed = (await toolOf(tools, 'workitem_upsert').execute({ workId: 't1',
            items: [{ id: 'u1', workitem: '新口径' }],
        })) as { items: Array<{ id: string; workitem: string; status: string }> };
        expect(changed.items[0]).toMatchObject({ id: 'u1', workitem: '新口径', status: 'open' });

        const done = (await toolOf(tools, 'workitem_upsert').execute({ workId: 't1',
            items: [{ id: 'u1', status: 'done' }],
        })) as { items: Array<{ id: string; status: string }> };
        expect(done.items[0]?.status).toBe('done');
        expect(store.workItemOf('t1', 'u1')?.status).toBe('done');

        await expect(
            toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ id: 'u1', status: 'closed' }] }),
        ).rejects.toThrow(/验收|closed/);
    });

    it('workitem_upsert 的 items 里没有 plan / todos / owner 这些格子；没有 batch 参数', async () => {
        const { tools } = setup();
        const upsert = toolOf(tools, 'workitem_upsert') as unknown as {
            inputSchema: { shape: { items: { element: { shape: Record<string, unknown> } } } };
        };
        expect(Object.keys(upsert.inputSchema.shape)).toEqual(['workId', 'items']);
        expect(Object.keys(upsert.inputSchema.shape.items.element.shape).sort()).toEqual([
            'id',
            'priority',
            'status',
            'workitem',
        ]);
        for (const dead of ['plan', 'todos', 'owner', 'accept', 'parent', 'note', 'progress']) {
            expect(Object.keys(upsert.inputSchema.shape.items.element.shape)).not.toContain(dead);
        }
    });

    it('priority：新建必填 P0-P3；不改时沿用；null（清成未设）被拒；写回 get / list', async () => {
        const { store, tools } = setup();
        // 新建没带 priority → 被拒，不落库
        await expect(
            toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ workitem: '没定级' }] }),
        ).rejects.toThrow(/新建 WorkItem 必须设置 priority/);
        await expect(
            toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ workitem: '没定级', priority: null }] }),
        ).rejects.toThrow(/新建 WorkItem 必须设置 priority/);
        expect(store.listWorkItems('t1')).toHaveLength(0);

        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ workitem: 'A', priority: 'P0' }] });
        expect(store.workItemOf('t1', 'u1')?.priority).toBe('P0');
        // 不给 priority 的更新不动它；改 status 也不把它抹掉
        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ id: 'u1', status: 'done' }] });
        expect(store.workItemOf('t1', 'u1')?.priority).toBe('P0');
        // 降级
        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ id: 'u1', priority: 'P2' }] });
        expect(store.workItemOf('t1', 'u1')?.priority).toBe('P2');
        // 清成未设 → 被拒（入库需求必须有优先级）
        await expect(
            toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ id: 'u1', priority: null }] }),
        ).rejects.toThrow(/优先级必填/);
        expect(store.workItemOf('t1', 'u1')?.priority).toBe('P2');
        // get / list 也带出 priority
        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ id: 'u1', priority: 'P1' }] });
        const got = (await toolOf(tools, 'workitem_get').execute({ workId: 't1', ids: ['u1'] })) as {
            items: Array<{ priority: string | null }>;
        };
        expect(got.items[0]?.priority).toBe('P1');
        const listed = (await toolOf(tools, 'workitem_list').execute({ workId: 't1' })) as {
            items: Array<{ priority: string | null }>;
        };
        expect(listed.items[0]?.priority).toBe('P1');
        // 非法枚举被拒（store 层校验兜住）
        await expect(
            toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ id: 'u1', priority: 'P9' }] }),
        ).rejects.toThrow();
    });

    it('自动盖「来自哪句话」（宿主给的触发消息），模型不用也不能填', async () => {
        const { tools } = setup('t1', { sourceOf: () => 'u-mwwtvgiy-7' });
        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ workitem: '导出可用', priority: 'P2' }] });
        const got = (await toolOf(tools, 'workitem_get').execute({ workId: 't1', ids: ['u1'] })) as {
            items: Array<{ source?: string }>;
        };
        expect(got.items[0]?.source).toBe('u-mwwtvgiy-7');
    });

    it('workitem_get：一次多条；不存在的报错', async () => {
        const { tools } = setup();
        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ workitem: 'A', priority: 'P2' }, { workitem: 'B', priority: 'P2' }] });
        const byIds = (await toolOf(tools, 'workitem_get').execute({ workId: 't1', ids: ['u1', 'u2'] })) as {
            items: Array<{ id: string; number: number }>;
        };
        expect(byIds.items.map((item) => item.id)).toEqual(['u1', 'u2']);
        await expect(toolOf(tools, 'workitem_get').execute({ workId: 't1', ids: ['nope'] })).rejects.toThrow(/WorkItem不存在/);
    });

    it('workitem_list：全账本 / 按状态，带 counts', async () => {
        const { tools } = setup();
        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ workitem: 'A', priority: 'P2' }, { workitem: 'B', priority: 'P2' }] });
        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1', items: [{ id: 'u1', status: 'done' }] });
        const all = (await toolOf(tools, 'workitem_list').execute({ workId: 't1',})) as {
            items: Array<{ id: string; status: string }>;
            counts: { open: number; done: number; closed: number };
        };
        expect(all.items).toHaveLength(2);
        expect(all.counts).toEqual({ open: 1, done: 1, closed: 0 });
        const done = (await toolOf(tools, 'workitem_list').execute({ workId: 't1', status: 'done' })) as {
            items: Array<{ id: string }>;
        };
        expect(done.items.map((item) => item.id)).toEqual(['u1']);
    });

    it('workitem_drop：一次多条真删 + 落 journal（原因留痕）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'workitem_upsert').execute({ workId: 't1',
            items: [{ workitem: 'A', priority: 'P2' }, { workitem: 'B', priority: 'P2' }, { workitem: 'C', priority: 'P2' }],
        });
        const dropped = (await toolOf(tools, 'workitem_drop').execute({ workId: 't1',
            ids: ['u1', 'u3'],
            reason: '这两条不需要了',
        })) as { dropped: string[] };
        expect(dropped.dropped).toEqual(['u1', 'u3']);
        expect(store.listWorkItems('t1').map((workitem) => workitem.id)).toEqual(['u2']);
        const entry = store.journalOf('t1', 24).find((line) => line.text.includes('取消WorkItem'));
        expect(entry?.text).toContain('这两条不需要了');
    });

    it('workitem_move：跨 Work 移动 —— 目标 Work 重新分配号，正文 / 优先级带走，两边记 journal', async () => {
        const { store, tools } = setup('t-from');
        store.saveWork({
            id: 't-to',
            title: '目标 Work',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
        });
        store.saveWorkItem({ workId: 't-to', workitem: '已有的', status: 'open', priority: 'P2' });
        await toolOf(tools, 'workitem_upsert').execute({
            workId: 't-from',
            items: [{ workitem: '零碎需求', priority: 'P1' }],
        });
        store.attachArtifact('t-from', {
            url: 'https://example.com/a',
            kind: 'link',
            workItemId: 'u1',
        });
        const moved = (await toolOf(tools, 'workitem_move').execute({
            workId: 't-from',
            id: 'u1',
            toWorkId: 't-to',
        })) as { ok: boolean; item: { id: string; number: number; workitem: string; priority: string } };
        expect(moved.ok).toBe(true);
        expect(moved.item).toMatchObject({ workitem: '零碎需求', priority: 'P1', number: 2 });
        expect(store.listWorkItems('t-from')).toHaveLength(0);
        expect(store.listWorkItems('t-to').map((item) => item.workitem)).toEqual(['已有的', '零碎需求']);
        expect(store.journalOf('t-from', 24).some((line) => line.text.includes('移到 Work t-to'))).toBe(true);
        expect(store.journalOf('t-to', 24).some((line) => line.text.includes('从 Work t-from 移入'))).toBe(true);
        // 挂在 WorkItem 名下的产物跟着搬（目标 Work + 新 id 下可见，原 Work 下不再有）
        expect(store.listArtifacts('t-to', moved.item.id).some((artifact) => artifact.url === 'https://example.com/a')).toBe(true);
        expect(store.listArtifacts('t-from', 'u1')).toHaveLength(0);
        await expect(
            toolOf(tools, 'workitem_move').execute({ workId: 't-to', id: moved.item.id, toWorkId: 't-to' }),
        ).rejects.toThrow(/已经在目标 Work/);

        // 工具路径同样被 store 校验拦住：目标已归档 / 跨项目
        store.saveWork({
            id: 't-closed',
            title: '归档 Work',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'closed',
            closedAt: 1,
        });
        await expect(
            toolOf(tools, 'workitem_move').execute({ workId: 't-to', id: moved.item.id, toWorkId: 't-closed' }),
        ).rejects.toThrow(/已归档/);
        store.saveProject({ id: 'proj:other', name: '别的项目', dir: null, createdAt: 1 });
        store.saveWork({
            id: 't-other-proj',
            title: '别的项目的 Work',
            projectId: 'proj:other',
            dir: null,
            status: 'open',
            closedAt: null,
        });
        await expect(
            toolOf(tools, 'workitem_move').execute({ workId: 't-to', id: moved.item.id, toWorkId: 't-other-proj' }),
        ).rejects.toThrow(/同一项目/);
    });
});

describe('帮助文字', () => {
    it('workitem_upsert 写着用法（WorkItem 直接挂 Work，没有批）', () => {
        const { tools } = setup();
        const upsert = toolOf(tools, 'workitem_upsert').description ?? '';
        expect(upsert).toContain('账本怎么用（WorkItem 直接挂 Work，没有批）');
        expect(upsert).toContain('workitem_upsert');
        expect(upsert).toContain('新建必填 `priority`');
        expect(upsert).toContain('一个 Work = 一个完整需求单元');
        expect(upsert).toContain('workitem_move');
        expect(upsert).not.toContain('batch({ action:');
    });

    it('工具描述里不出现已退役的入口', () => {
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
    it('库里有旧号（迁移来的 25）而计数器没走过时：新号 26，不撞已有效 id、不覆盖旧条', () => {
        const { store } = setup('t-align');
        store.db
            .prepare(
                'INSERT INTO work_items (work_id, id, number, workitem, status, seq, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)',
            )
            .run('t-align', 'u25', 25, '老WorkItem', 'open', 1, 1, 1);
        expect(
            store.db.prepare('SELECT next FROM work_counters WHERE scope = ?').get('workitemnum:t-align'),
        ).toBeUndefined();

        const created = store.saveWorkItem({ workId: 't-align', workitem: '新WorkItem', status: 'open' });
        expect(created.number).toBe(26);
        expect(created.id).toBe('u26');
        expect(store.listWorkItems('t-align').map((r) => r.id)).toEqual(['u25', 'u26']);
        expect(store.workItemOf('t-align', 'u25')?.workitem).toBe('老WorkItem');
        expect(store.saveWorkItem({ workId: 't-align', workitem: '再来一条', status: 'open' }).number).toBe(27);
    });

    it('计数器领先（删过号）时不回收：仍按计数器走', () => {
        const { store } = setup('t-lead');
        store.saveWorkItem({ workId: 't-lead', workitem: 'A', status: 'open' });
        store.saveWorkItem({ workId: 't-lead', workitem: 'B', status: 'open' });
        const b = store.listWorkItems('t-lead').find((r) => r.number === 2);
        expect(b).toBeDefined();
        expect(store.removeWorkItem('t-lead', b?.id ?? '')).toBe(true);
        expect(store.saveWorkItem({ workId: 't-lead', workitem: 'C', status: 'open' }).number).toBe(3);
    });
});

describe('worker 受限视图（u78：workerScope 只能把已有条目标 done）', () => {
    it('没有 flow_move；workitem_upsert 只允许把已有条目标 done（不许新建 / 改正文 / reopen / closed）；不能 drop', async () => {
        const store = openTestStore(':memory:');
        store.saveWork({
            id: 't-w',
            title: 'worker 任务',
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
        });
        const a = store.saveWorkItem({ workId: 't-w', workitem: '第一条', status: 'open' });
        const closed = store.saveWorkItem({ workId: 't-w', workitem: '已验收', status: 'closed' });
        const tools = buildWorkTools({
            workItems: {
                store,
                workIdOf: (id) => String(id),
                workerScope: true,
            },
        });
        // worker 不给 flow_move
        expect(Object.keys(tools).includes('flow_move')).toBe(false);

        // 把已有条目标 done：允许
        const ok = (await toolOf(tools, 'workitem_upsert').execute({ workId: 't-w', items: [{ id: a.id, status: 'done' }] })) as {
            items: Array<{ id: string; status: string }>;
        };
        expect(ok.items[0]).toMatchObject({ id: a.id, status: 'done' });

        // 新建 / 改正文 / 标 open / 动 closed → 拒
        await expect(toolOf(tools, 'workitem_upsert').execute({ workId: 't-w', items: [{ workitem: '新条目' }] })).rejects.toThrow(
            /只许把已有条目标 done/,
        );
        await expect(
            toolOf(tools, 'workitem_upsert').execute({ workId: 't-w', items: [{ id: a.id, workitem: '改正文', status: 'done' }] }),
        ).rejects.toThrow(/不能改 WorkItem 正文/);
        await expect(toolOf(tools, 'workitem_upsert').execute({ workId: 't-w', items: [{ id: a.id, status: 'open' }] })).rejects.toThrow(
            /只能把已有 WorkItem 标 done/,
        );
        expect(closed.id).toBeDefined();
        // drop → 拒
        await expect(
            toolOf(tools, 'workitem_drop').execute({ workId: 't-w', ids: [a.id], reason: '不做了' }),
        ).rejects.toThrow(/worker 不能删 WorkItem/);
        await expect(
            toolOf(tools, 'workitem_upsert').execute({
                workId: 't-w',
                items: [{ id: a.id, priority: 'P0', status: 'done' }],
            }),
        ).rejects.toThrow(/worker 不能改 WorkItem 优先级/);
        // 跨 Work 移动同样不允许（worker 只能标 done）
        await expect(
            toolOf(tools, 'workitem_move').execute({ workId: 't-w', id: a.id, toWorkId: 't-other' }),
        ).rejects.toThrow(/worker 不能移动 WorkItem/);
    });
});
