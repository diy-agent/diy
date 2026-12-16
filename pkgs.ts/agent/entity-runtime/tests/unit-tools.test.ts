// unit-tools.test.ts —— 任务「需求账本」的 agent 工具（`unit_*`）：建条目、改条目、真删 + 留痕。
//
// 只测这一层自己的契约：id 分配、字段边界、状态推进、事件落点。
// board 的推导（ready / 三档分流 / 行文本）在 `units.test.ts`，不在这里重复。
//
// 2026-12-09 用户裁「只有一级」：父子那套（`parent` / 三层被拒 / 母项派生 / 删目标提升子项）
// 整体退役 —— 对应用例一起删掉。工具面也没变多：还是 6 个。

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { buildChatTools } from '../../chat-tools/src/index';

type Executable = { execute: (input: unknown) => Promise<unknown> };

function toolOf(tools: ReturnType<typeof buildChatTools>, name: string): Executable {
    return tools[name] as unknown as Executable;
}

let dir = '';

beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'diy2-units-'));
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

/** 一个挂在上面的任务房间工具集（taskId = 任务房间 id） */
function setup(taskId = 't1', extra: { sourceOf?: () => string | undefined } = {}) {
    const store = openTestStore(':memory:');
    // events.subject 有外键到 entities：任务必须先是实体（生产里房间本来就有身份行）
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
    const tools = buildChatTools({ cwd: dir, shell: false, units: { store, taskId, ...extra } });
    return { store, tools };
}


describe('unit 工具', () => {
    it('没有 units 落点就没有 unit_* 工具（非任务房间）', () => {
        const tools = buildChatTools({ cwd: dir, shell: false });
        expect(tools['unit_add']).toBeUndefined();
        expect(tools['unit_list']).toBeUndefined();
    });

    it('工具面：账本读写 + 一个批次入口（没有 link / 排期这类工具）', () => {
        const { tools } = setup();
        const names = Object.keys(tools).filter((name) => name.startsWith('unit_') || name.startsWith('batch_'));
        // `unit_batch` = 当前工作包（批级内容的唯一写入口）：批不是排期，但必须是**一个**工具
        expect(names.sort()).toEqual([
            'unit_add',
            'unit_batch',
            'unit_drop',
            'unit_get',
            'unit_list',
            'unit_update',
        ]);
    });

    it('unit_add：key 只是**本批别名**，真 id 由系统分配（u1 / u2…）', async () => {
        const { tools } = setup();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'second', requirement: '同批第二条' },
                { key: 'first', requirement: '同批第一条' },
            ],
        })) as { added: Array<{ id: string; requirement: string }>; ready: string[] };

        // 2026-12-01：身份 = `uN`（与 `#N` 同源），key 只在本批里当别名
        expect(added.added).toEqual([
            { id: 'u1', number: 1, key: 'second', requirement: '同批第二条' },
            { id: 'u2', number: 2, key: 'first', requirement: '同批第一条' },
        ]);
        // 一级账本：建出来就能挑，没有「母项不执行」这回事
        expect(added.ready).toEqual(['u1', 'u2']);
    });

    it('unit_add 一批平铺条目：没有 parent 参数（一级账本不会因为「没拆结构」抱怨）', async () => {
        const { tools } = setup();
        const add = toolOf(tools, 'unit_add') as unknown as {
            inputSchema: { shape: { items: { element: { shape: Record<string, unknown> } } } };
        };
        // 入参里**没有 `parent`**（一级账本）：加它的人会被这条测试拦住
        const keys = Object.keys(add.inputSchema.shape.items.element.shape);
        expect(keys).not.toContain('parent');
        // title / body 两个老参数已删（2026-12-10 用户：「不用兼容」）；plan / todos / accept / batch
        // 也不在 unit 上（2026-12-12「批次是容器」：它们属于 `unit_batch`）—— 再加回来会被这条拦住
        expect(keys.sort()).toEqual(['key', 'requirement']);

        const added = (await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', requirement: 'A' },
                { key: 'b', requirement: 'B' },
                { key: 'c', requirement: 'C' },
                { key: 'd', requirement: 'D' },
            ],
        })) as { warning?: string };
        expect(added.warning).toBeUndefined();
    });

    it('工具面没有「追加进展」的入口：update 只认需求 / 批注 / 状态', async () => {
        // 用户 2026-11-26：账本被当成 log 的嫌疑，一半来自「什么都能往里写」。
        // 这里钉住入口本身：unit_update 的入参里**没有** note / comment / progress / log 这类字段，
        // 想记进展只能写 journal（那不是账本）。加字段的人会被这条测试拦住。
        // 2026-12-12：plan / todos / accept / batch 也跟着不见了（批级内容搬去 `unit_batch`）。
        const { tools } = setup();
        const update = toolOf(tools, 'unit_update') as unknown as { inputSchema: { shape: Record<string, unknown> } };
        expect(Object.keys(update.inputSchema.shape).sort()).toEqual(['id', 'requirement', 'status']);
        for (const forbidden of ['note', 'comment', 'progress', 'log', 'update', 'latest', 'changes']) {
            expect(Object.keys(update.inputSchema.shape)).not.toContain(forbidden);
        }
    });

    it('unit 上没有 owner / plan / todos：库列已删，工具传进来也不落库（2026-12-13，u14）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                {
                    key: 'a',
                    requirement: '列重做',
                    // 老客户端 / 老习惯还在传这几项 —— schema 里没有，不会报错，但也不该落库
                    owner: 'bot:运维',
                    plan: '先改数据层',
                    todos: [{ text: '表建好' }],
                } as never,
            ],
        });
        const columns = (store.db.prepare('PRAGMA table_info(work_units)').all() as Array<{ name: string }>).map(
            (row) => row.name,
        );
        for (const dead of ['owner', 'plan', 'todos', 'accept', 'review_notes', 'batch', 'parent_id', 'kind']) {
            expect(columns).not.toContain(dead);
        }
        const unit = store.unitOf('t1', 'u1')!;
        expect(unit).toMatchObject({ requirement: '列重做', status: 'open' });
        const got = (await toolOf(tools, 'unit_get').execute({ id: 'u1' })) as Record<string, unknown>;
        expect(got['owner']).toBeUndefined();
        expect(got['plan']).toBeUndefined();
    });

    it('unit_add 自动盖「来自哪句话」（宿主给的触发消息），模型不用也不能填', async () => {
        const { tools } = setup('t1', { sourceOf: () => 'u-mwwtvgiy-7' });
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'a', requirement: '导出可用' }],
        })) as { added: Array<{ id: string }> };
        const got = (await toolOf(tools, 'unit_get').execute({ id: added.added[0]!.id })) as { source: string };
        expect(got.source).toBe('u-mwwtvgiy-7');
    });

    it('key 不合格 / 同批重名：整批拒绝，不半截写入', async () => {
        const { store, tools } = setup();
        await expect(toolOf(tools, 'unit_add').execute({ items: [{ key: 'Bad Key', requirement: 'x' }] })).rejects.toThrow(
            /key 只能用/,
        );
        await expect(
            toolOf(tools, 'unit_add').execute({
                items: [
                    { key: 'dup', requirement: 'x' },
                    { key: 'dup', requirement: 'y' },
                ],
            }),
        ).rejects.toThrow(/同批 key 重复/);

        // 2026-12-01：key 只是本批别名，**跨批复用同一个 key 无害**（真 id 是 uN，不复用）
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'keep', requirement: 'x' }] });
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'fresh', requirement: 'y' },
                { key: 'keep', requirement: 'z' },
            ],
        });
        expect(store.listUnits('t1').map((unit) => unit.id)).toEqual(['u1', 'u2', 'u3']);
    });

    it('update 推状态：open / closed 只影响自己那一格（单条焦点已退役）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', requirement: 'a' },
                { key: 'b', requirement: 'b' },
            ],
        });

        // 2026-12-13：单条焦点退役 —— 没进批的都在 ready（「做什么」由批次 todo 的勾表达）
        const listing = (await toolOf(tools, 'unit_list').execute({})) as { ready: Array<{ id: string }> };
        expect(listing.ready.map((item) => item.id)).toEqual(['u1', 'u2']);

        // bot 关不掉（关闭权在人）——收口由人点「完成」，落库那一下等价于这里的 store 写入
        await expect(toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'closed' })).rejects.toThrow(
            /关闭权在人/,
        );
        const cur = store.unitOf('t1', 'u1')!;
        store.saveUnit({
            taskId: 't1',
            id: 'u1',
            requirement: cur.requirement,
            status: 'closed',
        });
    });

    it('关闭权在人：bot 任何关闭尝试都被拒（人点「完成 / 取消」才收口）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', requirement: 'A' }] });
        await expect(toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'closed' })).rejects.toThrow(
            /关闭权在人/,
        );
        expect(store.unitOf('t1', 'u1')!.status).toBe('open');
    });

    it('unit_drop 真删（不牵连别的条目）；事件里留下需求首行 + reason', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', requirement: 'A' },
                { key: 'b', requirement: 'B' },
            ],
        });
        const dropped = (await toolOf(tools, 'unit_drop').execute({
            id: 'u1',
            reason: '这条不需要了',
        })) as { dropped: string; ready: string[] };
        expect(dropped.dropped).toBe('u1');
        expect(store.listUnits('t1').map((unit) => unit.id)).toEqual(['u2']);
        expect(dropped.ready).toEqual(['u2']);

        // 档案表退役（2026-12-13）：但「为什么没了」还得答得出 —— 落一条 journal（kind = decision）
        const entry = store.journalOf('t1').find((line) => line.text.includes('取消需求'));
        expect(entry?.text).toContain('这条不需要了');
    });

    it('unit_get 给全文（没有 plan / todos）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                {
                    key: 'a',
                    requirement: '用户原话：导出得能用',
                },
            ],
        });
        // bot 关不掉（关闭权在人）：收口由人点「完成」，这里直接写库模拟那一下
        const before = store.unitOf('t1', 'u1')!;
        store.saveUnit({
            taskId: 't1',
            id: 'u1',
            requirement: before.requirement,
            status: 'closed',
        });

        const got = (await toolOf(tools, 'unit_get').execute({ id: 'u1' })) as {
            requirement: string;
            status: string;
            plan?: string;
            todos?: unknown[];
        };
        expect(got.requirement).toBe('用户原话：导出得能用');
        expect(got.status).toBe('closed');
        // 条目详情里不再有批级内容（它们在同一批的 `unit_batch` 里）
        expect(got.plan).toBeUndefined();
        expect(got.todos).toBeUndefined();
    });

    it('不存在的 id 报错里带出路（先 unit_list）', async () => {
        const { tools } = setup();
        await expect(toolOf(tools, 'unit_get').execute({ id: 'nope' })).rejects.toThrow(/unit_list/);
    });
});

describe('档案退役（2026-12-13 用户裁：账本不要「改过什么」这本档案）', () => {
    it('unit_add / unit_update 不再落任何档案行（unit_events 表已经没了）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', requirement: '一' }] });
        await toolOf(tools, 'unit_update').execute({ id: 'u1', requirement: '一（改了口）' });
        const tables = store.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'unit_events'")
            .all();
        expect(tables).toEqual([]);
    });

    it('建完条目、还没开批 ⇒ 返回里指路 unit_batch；开了批就不再唠叨', async () => {
        const { tools } = setup();
        const first = (await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', requirement: 'a' }] })) as {
            next?: string;
        };
        expect(first.next).toContain('unit_batch');

        await toolOf(tools, 'unit_batch').execute({ action: 'open', title: '一批', requirements: ['u1'] });
        const second = (await toolOf(tools, 'unit_add').execute({ items: [{ key: 'b', requirement: 'b' }] })) as {
            next?: string;
        };
        expect(second.next).toBeUndefined();
    });

    it('unit_drop 的原因落 journal（档案没了，但不是没痕迹）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'y', requirement: '要删的' }] });
        await toolOf(tools, 'unit_drop').execute({ id: 'u1', reason: '不需要了' });
        expect(store.journalOf('t1').some((line) => line.kind === 'decision' && line.text.includes('不需要了'))).toBe(
            true,
        );
    });
});

describe('帮助文字：不看代码读描述也能说清怎么用（u8）', () => {
    it('unit_add 与 unit_batch 都写着同一段四步用法（两处共用一段，不各写一遍）', () => {
        const { tools } = setup();
        const add = toolOf(tools, 'unit_add').description ?? '';
        const batch = toolOf(tools, 'unit_batch').description ?? '';
        for (const text of [add, batch]) {
            expect(text).toContain('账本怎么用（四步）');
            expect(text).toContain('unit_add');
            expect(text).toContain('unit_batch({ action: "open"');
            expect(text).toContain('unit_batch({ action: "accept"');
        }
    });

    it('工具描述里不出现已退役的入口（unit_focus / 单条焦点 / unit_history / units.raw）', () => {
        const { tools } = setup();
        const all = Object.values(tools)
            .map((item) => (item as unknown as { description?: string }).description ?? '')
            .join('\n');
        for (const gone of ['unit_focus', 'unit_history', 'units.raw', '单条焦点']) {
            expect(all).not.toContain(gone);
        }
        // 账本工具就这五个 + 批次那一个
        expect(Object.keys(tools).filter((name) => name.startsWith('unit')).sort()).toEqual([
            'unit_add',
            'unit_batch',
            'unit_drop',
            'unit_get',
            'unit_list',
            'unit_update',
        ]);
    });

    it('unit_list 的回包里带当前批摘要（todo 勾到哪、几条批注没收）', async () => {
        const { tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', requirement: 'A' }] });
        await toolOf(tools, 'unit_batch').execute({
            action: 'open',
            title: '批一',
            requirements: ['u1'],
            todos: [{ text: '一', done: true }, { text: '二' }],
        });
        const list = (await toolOf(tools, 'unit_list').execute({})) as {
            batch?: { todos: { done: number; total: number }; notesPending: number };
        };
        expect(list.batch?.todos).toEqual({ done: 1, total: 2 });
        expect(list.batch?.notesPending).toBe(0);
    });
});

describe('人的批注：三态（待改 → 待复查 → 已收），挂在批次上', () => {
    it('bot 盖章把批注推到「待复查」；没收掉挡收批；收掉只有人能收', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', requirement: 'A' }] });
        await toolOf(tools, 'unit_batch').execute({ action: 'open', title: 'A 这批', requirements: ['u1'] });
        // 人写一条批注（服务端那条路在 RPC；这里直接写库模拟 —— 批注只挂在批次上）
        store.annotateBatchNote('t1', '文件名不对');

        // ① 待改：上下文 / unit_batch 的回包都能看到（bot 一眼知道该自己动）
        const opened = (await toolOf(tools, 'unit_batch').execute({ action: 'update', plan: '照做' })) as {
            notes?: Array<{ id: string; state: string }>;
        };
        expect(opened.notes?.[0]).toMatchObject({ id: 'n1', state: 'todo' });

        // ② bot 盖章 → 待复查（reply 必填：人抬头才知道回来复查什么）
        await toolOf(tools, 'unit_batch').execute({ action: 'reply', noteId: 'n1', reply: '改成 export.csv' });
        const note = store.activeBatchOf('t1')!.notes[0]!;
        expect(note.state).toBe('check');
        expect(note.reply).toBe('改成 export.csv');

        // ③ 还有批注没收掉 ⇒ 收批被拒（同「有待改就不给收」口径）；收掉是人的动作
        await expect(toolOf(tools, 'unit_batch').execute({ action: 'accept' })).rejects.toThrow(/批注/);
        store.resolveBatchNote('t1', 'n1');
        expect(store.activeBatchOf('t1')!.notes[0]!.state).toBe('done');
        const accepted = (await toolOf(tools, 'unit_batch').execute({ action: 'accept' })) as { closed?: boolean };
        expect(accepted.closed).toBe(true);
    });
});
