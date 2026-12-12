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
import { buildRoomTools } from '../src/tools/index';

type Executable = { execute: (input: unknown) => Promise<unknown> };

function toolOf(tools: ReturnType<typeof buildRoomTools>, name: string): Executable {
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
    const tools = buildRoomTools({ cwd: dir, shell: false, units: { store, taskId, ...extra } });
    return { store, tools };
}


describe('unit 工具', () => {
    it('没有 units 落点就没有 unit_* 工具（非任务房间）', () => {
        const tools = buildRoomTools({ cwd: dir, shell: false });
        expect(tools['unit_add']).toBeUndefined();
        expect(tools['unit_list']).toBeUndefined();
    });

    it('工具面只剩账本读写：没有 link / batch 这类排期工具', () => {
        const { tools } = setup();
        const names = Object.keys(tools).filter((name) => name.startsWith('unit_') || name.startsWith('batch_'));
        expect(names.sort()).toEqual([
            'unit_add',
            'unit_drop',
            'unit_focus',
            'unit_get',
            'unit_history',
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
            { id: 'u1', number: 1, key: 'second', requirement: '同批第二条', batch: '' },
            { id: 'u2', number: 2, key: 'first', requirement: '同批第一条', batch: '' },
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
        // title / body 两个老参数已删（2026-12-10 用户：「不用兼容」）—— 再加回来会被这条拦住
        expect(keys.sort()).toEqual(['accept', 'batch', 'key', 'owner', 'plan', 'requirement', 'todos']);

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

    it('工具面没有「追加进展」的入口：update 只认需求 / 计划 / 验收 / owner 字段', async () => {
        // 用户 2026-11-26：账本被当成 log 的嫌疑，一半来自「什么都能往里写」。
        // 这里钉住入口本身：unit_update 的入参里**没有** note / comment / progress / log 这类字段，
        // 想记进展只能写 journal（那不是账本）。加字段的人会被这条测试拦住。
        const { tools } = setup();
        const update = toolOf(tools, 'unit_update') as unknown as { inputSchema: { shape: Record<string, unknown> } };
        expect(Object.keys(update.inputSchema.shape).sort()).toEqual([
            'accept',
            'batch',
            'id',
            'notes',
            'owner',
            'plan',
            'requirement',
            'status',
            'todos',
        ]);
        for (const forbidden of ['note', 'comment', 'progress', 'log', 'update', 'latest', 'changes']) {
            expect(Object.keys(update.inputSchema.shape)).not.toContain(forbidden);
        }
    });

    it('unit_update 写 owner：空串 = 待认领，写谁就是谁', async () => {
        const { tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', requirement: 'A' }] });
        const got = (await toolOf(tools, 'unit_get').execute({ id: 'u1' })) as { owner: string };
        expect(got.owner).toBe('');

        await toolOf(tools, 'unit_update').execute({ id: 'u1', owner: 'bot:运维' });
        const after = (await toolOf(tools, 'unit_get').execute({ id: 'u1' })) as { owner: string };
        expect(after.owner).toBe('bot:运维');
    });

    it('unit_add 带 batch：同一批同值、tree 行带「批:」；unit_update 能改/取消批次', async () => {
        const { tools, store } = setup();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', requirement: '列重做', batch: 'ledger-ui' },
                { key: 'b', requirement: '类型过滤', batch: 'ledger-ui' },
                { key: 'c', requirement: '另起一批', batch: 'context-size' },
                { key: 'd', requirement: '没分批' },
            ],
        })) as { added: Array<{ id: string; batch: string }> };
        expect(added.added.map((row) => row.batch)).toEqual(['ledger-ui', 'ledger-ui', 'context-size', '']);
        // 上下文里模型读得到批次（unit_list 与 units 节同一条 `unitTreeLines`）——
        // 否则它下一轮没法沿用同一个短名，批次就成了只有界面看得见的东西
        const listed = (await toolOf(tools, 'unit_list').execute({})) as { tree: string[] };
        expect(listed.tree[0]).toContain('批:ledger-ui');
        expect(listed.tree[3]).not.toContain('批:');

        // 改批次：只是标签，不动状态；空串 = 取消分批
        await toolOf(tools, 'unit_update').execute({ id: 'u4', batch: 'ledger-ui' });
        expect(store.unitOf('t1', 'u4')?.batch).toBe('ledger-ui');
        expect(store.unitOf('t1', 'u4')?.status).toBe('open');
        await toolOf(tools, 'unit_update').execute({ id: 'u4', batch: '' });
        expect(store.unitOf('t1', 'u4')?.batch).toBe('');
    });

    it('unit_add 自动盖「来自哪句话」（宿主给的触发消息），模型不用也不能填', async () => {
        const { tools } = setup('t1', { sourceOf: () => 'u-mwwtvgiy-7' });
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'a', requirement: '导出可用', accept: '点一下真落文件' }],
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

    it('update 推状态：open / closed 只影响自己那一格；聚焦是任务级的另一件事', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', requirement: 'a', todos: [{ text: '验收一' }] },
                { key: 'b', requirement: 'b' },
            ],
        });

        // 2026-12-09 同构：状态只剩 open / closed，「在做」由 unit_focus 表达（任务级单值）
        await toolOf(tools, 'unit_focus').execute({ id: 'u1' });
        const listing = (await toolOf(tools, 'unit_list').execute({})) as {
            focus?: { id: string };
            ready: Array<{ id: string }>;
        };
        expect(listing.focus?.id).toBe('u1');
        // 聚焦的那条不再出现在 ready 里（这一轮就做它，不用再挑）；b 仍然能挑
        expect(listing.ready.map((item) => item.id)).toEqual(['u2']);

        // bot 关不掉（关闭权在人）——收口由人点「完成」，落库那一下等价于这里的 store 写入
        await expect(toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'closed' })).rejects.toThrow(
            /关闭权在人/,
        );
        const cur = store.unitOf('t1', 'u1')!;
        store.saveUnit({
            taskId: 't1',
            id: 'u1',
            requirement: cur.requirement,
            plan: cur.plan,
            todos: cur.todos,
            status: 'closed',
            owner: cur.owner,
        });
    });

    it('todo 只有一个勾：done 由 bot 写；老的 humanDone 字段进来也不认', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                {
                    key: 'a',
                    requirement: 'A',
                    // 老客户端可能还在传 humanDone —— 不认、也不报错
                    todos: [{ text: '验收一', done: true, humanDone: true } as never],
                },
            ],
        });
        const todos = store.unitOf('t1', 'u1')!.todos;
        expect(todos.map((todo) => todo.text)).toEqual(['验收一']);
        expect(todos[0]!.done).toBe(true);
        expect(Object.keys(todos[0]!).sort()).toEqual(['done', 'id', 'note', 'text']);
    });

    it('关闭权在人：bot 任何关闭尝试都被拒（人点「完成 / 取消」才收口）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', requirement: 'A' }] });
        // todo 全勾了也关不掉 —— 账本上没有「验收过」这个可由 bot 写的事实
        await toolOf(tools, 'unit_update').execute({ id: 'u1', todos: [{ text: '一', done: true }] });
        await expect(toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'closed' })).rejects.toThrow(
            /关闭权在人/,
        );
        expect(store.unitOf('t1', 'u1')!.status).toBe('open');
    });

    it('重发 todo 整列：done 以本次为准，不按下标继承别人的勾', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'a', requirement: 'A', todos: [{ text: '旧一', done: true }, { text: '旧二' }] }],
        });
        // 前面插一条全新的：新条目不能凭空带上「已做完」
        await toolOf(tools, 'unit_update').execute({
            id: 'u1',
            todos: [{ text: '全新的一条' }, { text: '旧一', done: true }, { text: '旧二' }],
        });
        const todos = store.unitOf('t1', 'u1')!.todos;
        expect(todos.map((todo) => todo.done)).toEqual([false, true, false]);
        // 需求全文不被计划 / todo 的改动带偏
        expect(store.unitOf('t1', 'u1')!.requirement).toBe('A');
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

        const removal = store.unitEventsOf('t1').find((event) => event.event === 'task.unit.dropped');
        expect(removal?.data).toMatchObject({ id: 'u1', requirement: 'A', reason: '这条不需要了' });
    });

    it('unit_get 给全文；unit_history 按新→旧列事件', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                {
                    key: 'a',
                    title: 'a',
                    requirement: '用户原话：导出得能用',
                    plan: '先改导出，再补测试',
                    todos: [{ text: '导出真落文件' }],
                },
            ],
        });
        // bot 关不掉（关闭权在人）：收口由人点「完成」，这里直接写库模拟那一下
        const before = store.unitOf('t1', 'u1')!;
        store.saveUnit({
            taskId: 't1',
            id: 'u1',
            requirement: before.requirement,
            plan: before.plan,
            todos: before.todos,
            status: 'closed',
            owner: before.owner,
        });

        const got = (await toolOf(tools, 'unit_get').execute({ id: 'u1' })) as {
            requirement: string;
            plan: string;
            status: string;
        };
        expect(got.requirement).toBe('用户原话：导出得能用');
        expect(got.plan).toBe('先改导出，再补测试');
        expect(got.status).toBe('closed');

        const history = (await toolOf(tools, 'unit_history').execute({ limit: 10 })) as {
            events: Array<{ event: string }>;
        };
        // 人点「完成」那一下走 store（不产生工具事件）—— 所以历史里只有建条目那一条
        expect(history.events.map((event) => event.event)).toEqual(['unit.added']);
    });

    it('不存在的 id 报错里带出路（先 unit_list）', async () => {
        const { tools } = setup();
        await expect(toolOf(tools, 'unit_get').execute({ id: 'nope' })).rejects.toThrow(/unit_list/);
    });
});

describe('账本变化只记档案（##236：不再投递进会话窗口）', () => {
    // 2026-12-10 用户裁：「投递到会话窗口里的账本 / 日志这些挺乱的，要停止投递」。
    // 所以这组不再验「发了几条房间消息」（那一层已经删了），只验档案本身：
    // 每一次写都落一条 `task.unit.*`，一条不丢 —— 账本页与工具的历史读的就是它。

    it('unit_add 建 3 条 → 3 条 `task.unit.added` 档案（一条需求一个档案）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', requirement: '一' },
                { key: 'b', requirement: '二' },
                { key: 'c', requirement: '三' },
            ],
        });

        const added = store.unitEventsOf('t1').filter((event) => event.event === 'task.unit.added');
        expect(added).toHaveLength(3);
    });

    it('建完条目还没聚焦 ⇒ 返回里带 next 指路；聚焦过就不再唠叨', async () => {
        const { tools } = setup();
        const first = (await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', requirement: 'a' }] })) as {
            next?: string;
        };
        expect(first.next).toContain('unit_focus');

        await toolOf(tools, 'unit_focus').execute({ id: 'u1' });
        const second = (await toolOf(tools, 'unit_add').execute({ items: [{ key: 'b', requirement: 'b' }] })) as {
            next?: string;
        };
        expect(second.next).toBeUndefined();
    });

    it('unit_add 只建 1 条的档案里带 id 与 #号（人查得回是哪条）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'only', requirement: '唯一一条' }] });

        const added = store.unitEventsOf('t1').filter((event) => event.event === 'task.unit.added');
        expect(added).toHaveLength(1);
        expect(added[0]!.data).toMatchObject({ id: expect.any(String), number: expect.any(Number), requirement: '唯一一条' });
    });

    it('unit_update 改 todo → 落一条 `task.unit.updated`', async () => {
        const { store, tools } = setup();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'x', requirement: '要做的事', todos: [{ text: '验收一' }] }],
        })) as { added: { id: string }[] };
        await toolOf(tools, 'unit_update').execute({ id: added.added[0]!.id, todos: [{ text: '验收一', done: true }] });

        const updated = store.unitEventsOf('t1').filter((event) => event.event === 'task.unit.updated');
        expect(updated).toHaveLength(1);
        expect(updated[0]!.data).toMatchObject({ id: added.added[0]!.id });
    });

    it('unit_drop 删一条 → 落一条 `task.unit.dropped`（带 reason）', async () => {
        const { store, tools } = setup();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'y', requirement: '要删的' }],
        })) as { added: { id: string }[] };

        await toolOf(tools, 'unit_drop').execute({ id: added.added[0]!.id, reason: '不需要了' });

        const dropped = store.unitEventsOf('t1').filter((event) => event.event === 'task.unit.dropped');
        expect(dropped).toHaveLength(1);
        expect(dropped[0]!.data).toMatchObject({ id: added.added[0]!.id, reason: '不需要了' });
    });
});

describe('人的批注：三态（待改 → 待复查 → 已收）', () => {
    it('bot 盖章把批注推到「待复查」；收掉只有人能收（bot 的 notes 参数没有 resolved）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', requirement: 'A' }] });
        const unit = store.unitOf('t1', 'u1')!;
        // 人写一条批注（服务端那条路在 RPC；这里直接写库模拟）
        store.saveUnit({
            taskId: 't1',
            id: 'u1',
            requirement: unit.requirement,
            plan: unit.plan,
            todos: unit.todos,
            reviewNotes: [{ id: 'n1', at: 1, text: '文件名不对', botDone: false, reply: '', resolved: false }],
            status: 'open',
            owner: unit.owner,
        });

        // ① 待改：树行尾点出来（bot 一眼知道该自己动）
        const text = toolOf(tools, 'unit_list');
        const boardLine = (await text.execute({})) as { tree?: string[] };
        expect(boardLine.tree?.join('\n')).toContain('待改 1');

        // ② bot 盖章 → 待复查
        await toolOf(tools, 'unit_update').execute({ id: 'u1', notes: [{ id: 'n1', done: true, reply: '改成 export.csv' }] });
        const note = store.unitOf('t1', 'u1')!.reviewNotes[0]!;
        expect(note.botDone).toBe(true);
        expect(note.reply).toBe('改成 export.csv');
        expect(note.resolved).toBe(false);

        // ③ bot 写不动 resolved：塞进来也落不了库（参数里没有这一项，收掉必须走人的那条路）
        await toolOf(tools, 'unit_update').execute({
            id: 'u1',
            notes: [{ id: 'n1', done: true, reply: '再改一次', resolved: true } as never],
        });
        expect(store.unitOf('t1', 'u1')!.reviewNotes[0]!.resolved).toBe(false);
    });
});
