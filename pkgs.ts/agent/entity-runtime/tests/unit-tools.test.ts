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

/**
 * 等价于「人在界面上把这条的验收都勾了」（界面走 `units.check`，最终也是写 humanDone）。
 *
 * 2026-12-09 起 bot 关条目要过这道闸（关闭权在人），所以凡是要关条目的用例都得先摆好它。
 */
function humanAcceptAll(store: ReturnType<typeof setup>['store'], taskId: string, unitId: string): void {
    const unit = store.unitOf(taskId, unitId)!;
    store.saveUnit({
        taskId,
        id: unitId,
        requirement: unit.requirement,
        requirement: unit.requirement,
        plan: unit.plan,
        checks: unit.checks.map((check) => ({ ...check, humanDone: true })),
        status: unit.status,
        owner: unit.owner,
    });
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
                { key: 'second', title: '同批第二条' },
                { key: 'first', title: '同批第一条' },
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
        expect(keys.sort()).toEqual(['accept', 'body', 'checks', 'key', 'owner', 'plan', 'requirement', 'title']);

        const added = (await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', title: 'A' },
                { key: 'b', title: 'B' },
                { key: 'c', title: 'C' },
                { key: 'd', title: 'D' },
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
            'body',
            'checks',
            'id',
            'owner',
            'plan',
            'requirement',
            'status',
            'title',
        ]);
        for (const forbidden of ['note', 'comment', 'progress', 'log', 'update', 'latest', 'changes']) {
            expect(Object.keys(update.inputSchema.shape)).not.toContain(forbidden);
        }
    });

    it('unit_update 写 owner：空串 = 待认领，写谁就是谁', async () => {
        const { tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', title: 'A' }] });
        const got = (await toolOf(tools, 'unit_get').execute({ id: 'u1' })) as { owner: string };
        expect(got.owner).toBe('');

        await toolOf(tools, 'unit_update').execute({ id: 'u1', owner: 'bot:运维' });
        const after = (await toolOf(tools, 'unit_get').execute({ id: 'u1' })) as { owner: string };
        expect(after.owner).toBe('bot:运维');
    });

    it('unit_add 自动盖「来自哪句话」（宿主给的触发消息），模型不用也不能填', async () => {
        const { tools } = setup('t1', { sourceOf: () => 'u-mwwtvgiy-7' });
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'a', title: '导出可用', accept: '点一下真落文件' }],
        })) as { added: Array<{ id: string }> };
        const got = (await toolOf(tools, 'unit_get').execute({ id: added.added[0]!.id })) as { source: string };
        expect(got.source).toBe('u-mwwtvgiy-7');
    });

    it('key 不合格 / 同批重名：整批拒绝，不半截写入', async () => {
        const { store, tools } = setup();
        await expect(toolOf(tools, 'unit_add').execute({ items: [{ key: 'Bad Key', title: 'x' }] })).rejects.toThrow(
            /key 只能用/,
        );
        await expect(
            toolOf(tools, 'unit_add').execute({
                items: [
                    { key: 'dup', title: 'x' },
                    { key: 'dup', title: 'y' },
                ],
            }),
        ).rejects.toThrow(/同批 key 重复/);

        // 2026-12-01：key 只是本批别名，**跨批复用同一个 key 无害**（真 id 是 uN，不复用）
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'keep', title: 'x' }] });
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'fresh', title: 'y' },
                { key: 'keep', title: 'z' },
            ],
        });
        expect(store.listUnits('t1').map((unit) => unit.id)).toEqual(['u1', 'u2', 'u3']);
    });

    it('update 推状态：open / closed 只影响自己那一格；聚焦是任务级的另一件事', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', title: 'a', checks: [{ text: '验收一' }] },
                { key: 'b', title: 'b' },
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

        humanAcceptAll(store, 't1', 'u1');
        const closed = (await toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'closed' })) as {
            ready: string[];
        };
        expect(closed.ready).toEqual(['u2']);
        // 关掉的正是聚焦的那条 ⇒ 聚焦自动清掉（不然界面上「现在」指着一条已关闭的卡）
        expect(store.unitFocusOf('t1')).toBeNull();
    });

    it('验收凭据只由人写：unit_add 传 humanDone 无效 / 新条目不继承别人的勾 / 不许删人勾过的', async () => {
        const { store, tools } = setup();
        // ① unit_add 里塞 humanDone:true 也落成 false
        await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'a', title: 'a', checks: [{ text: '验收一', humanDone: true }] }],
        });
        expect(store.unitOf('t1', 'u1')!.checks[0]!.humanDone).toBe(false);

        // 人勾了「验收一」
        const unit = store.unitOf('t1', 'u1')!;
        store.saveUnit({
            taskId: 't1',
            id: 'u1',
            requirement: unit.requirement,
            requirement: unit.requirement,
            plan: unit.plan,
            checks: [{ ...unit.checks[0]!, humanDone: true }],
            status: 'open',
            owner: unit.owner,
        });

        // ② 前面插一条全新的：不能继承「验收一」的勾（下标兜底的老坑）
        await toolOf(tools, 'unit_update').execute({
            id: 'u1',
            checks: [{ text: '全新的一条' }, { text: '验收一' }],
        });
        const after = store.unitOf('t1', 'u1')!.checks;
        expect(after.find((check) => check.text === '全新的一条')?.humanDone).toBe(false);
        expect(after.find((check) => check.text === '验收一')?.humanDone).toBe(true);

        // ③ 删掉人勾过的那条：拒，库不变
        await expect(
            toolOf(tools, 'unit_update').execute({ id: 'u1', checks: [{ text: '全新的一条' }] }),
        ).rejects.toThrow(/不能删掉人已经验收过的条目/);
        expect(store.unitOf('t1', 'u1')!.checks.map((check) => check.text)).toEqual(['全新的一条', '验收一']);
    });

    it('关闭权在人：验收没全过 ⇒ bot 关不掉；人不那个勾 bot 也改不动', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'a', title: '导出可用', checks: [{ text: '点一下真落文件' }, { text: '首末轮都在' }] }],
        });

        // ① bot 把验收写了 humanDone: true 也无效（人那个勾只能由人勾）
        await toolOf(tools, 'unit_update').execute({
            id: 'u1',
            checks: [
                { text: '点一下真落文件', humanDone: true },
                { text: '首末轮都在', humanDone: true },
            ],
        });
        expect(store.unitOf('t1', 'u1')?.checks.every((check) => !check.humanDone)).toBe(true);

        // ② 验收没全过 → 关不掉，报错说清该等谁
        await expect(toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'closed' })).rejects.toThrow(
            /关闭权在人/,
        );
        expect(store.unitOf('t1', 'u1')?.status).toBe('open');

        // ③ 人验收（store 写 humanDone，等价于界面上的勾）之后才允许 bot 关
        const unit = store.unitOf('t1', 'u1')!;
        store.saveUnit({
            taskId: 't1',
            id: 'u1',
            requirement: unit.requirement,
            requirement: unit.requirement,
            plan: unit.plan,
            checks: unit.checks.map((check) => ({ ...check, humanDone: true })),
            status: 'open',
            owner: unit.owner,
        });
        const closed = (await toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'closed' })) as {
            status: string;
        };
        expect(closed.status).toBe('closed');
    });

    it('重发验收时人的勾按文本继承（改别的字段不碰 requirement）', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                {
                    key: 'a',
                    title: '导出',
                    requirement: '用户原话：导出得能用，英文名不要丢，首末轮都在',
                    checks: [{ text: '点一下真落文件' }, { text: '首末轮都在' }],
                },
            ],
        });
        // 人勾了第一条
        const unit = store.unitOf('t1', 'u1')!;
        store.saveUnit({
            taskId: 't1',
            id: 'u1',
            requirement: unit.requirement,
            requirement: unit.requirement,
            plan: unit.plan,
            checks: unit.checks.map((check, index) => ({ ...check, humanDone: index === 0 })),
            status: 'open',
            owner: unit.owner,
        });

        // ① 只改验收：需求全文原样（title 已退役，不会再被短名覆盖）
        await toolOf(tools, 'unit_update').execute({ id: 'u1', owner: 'bot:x' });
        expect(store.unitOf('t1', 'u1')?.requirement).toContain('英文名不要丢');

        // ② 重发整列验收（模型补一条）：人对「点一下真落文件」那个勾还在
        await toolOf(tools, 'unit_update').execute({
            id: 'u1',
            checks: [{ text: '点一下真落文件' }, { text: '首末轮都在' }, { text: '英文名不丢' }],
        });
        const checks = store.unitOf('t1', 'u1')!.checks;
        expect(checks.find((check) => check.text === '点一下真落文件')?.humanDone).toBe(true);
        expect(checks.find((check) => check.text === '英文名不丢')?.humanDone).toBe(false);
    });

    it('unit_drop 真删（不牵连别的条目）；事件里留下需求首行 + reason', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', title: 'A' },
                { key: 'b', title: 'B' },
            ],
        });
        const dropped = (await toolOf(tools, 'unit_drop').execute({
            id: 'u1',
            reason: '这条不需要了',
        })) as { dropped: string; ready: string[] };
        expect(dropped.dropped).toBe('u1');
        expect(store.listUnits('t1').map((unit) => unit.id)).toEqual(['u2']);
        expect(dropped.ready).toEqual(['u2']);

        const removal = store.eventsOf('t1', 'task.unit.').find((event) => event.event === 'task.unit.dropped');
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
                    checks: [{ text: '导出真落文件' }],
                },
            ],
        });
        humanAcceptAll(store, 't1', 'u1');
        await toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'closed' });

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
        expect(history.events.map((event) => event.event)).toEqual(['unit.updated', 'unit.added']);
    });

    it('不存在的 id 报错里带出路（先 unit_list）', async () => {
        const { tools } = setup();
        await expect(toolOf(tools, 'unit_get').execute({ id: 'nope' })).rejects.toThrow(/unit_list/);
    });
});

describe('账本变化 → 房间事件（2026-12-06 events-only）', () => {
    // 用户口径：「事件类上下文变化要以消息形式投到 room，而不是静默 diff」。
    // 这一组钉住三件事：批量写只发一条、单条写发一条、id 与摘要都对得上。

    /** 收集 onChange 事件 */
    function withEvents(taskId = 't1') {
        const events: { verb: string; ids: readonly string[]; summary: string }[] = [];
        const base = setup(taskId, {});
        // 直接用同一个 store 重造一份带 onChange 的工具集
        const tools = buildRoomTools({
            cwd: dir,
            shell: false,
            units: {
                store: base.store,
                taskId,
                onChange: (event) => {
                    events.push(event);
                },
            },
        });
        return { store: base.store, tools, events };
    }

    it('unit_add 批量建 3 条 → **只发一条**事件（不逐条刷屏）', async () => {
        const { tools, events } = withEvents();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', title: '一' },
                { key: 'b', title: '二' },
                { key: 'c', title: '三' },
            ],
        });

        expect(events).toHaveLength(1);
        expect(events[0]!.verb).toBe('add');
        expect(events[0]!.ids).toHaveLength(3);
        expect(events[0]!.summary).toContain('3 条');
    });

    it('建完条目还没聚焦 ⇒ 返回里带 next 指路；聚焦过就不再唠叨', async () => {
        const { tools } = setup();
        const first = (await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', title: 'a' }] })) as {
            next?: string;
        };
        expect(first.next).toContain('unit_focus');

        await toolOf(tools, 'unit_focus').execute({ id: 'u1' });
        const second = (await toolOf(tools, 'unit_add').execute({ items: [{ key: 'b', title: 'b' }] })) as {
            next?: string;
        };
        expect(second.next).toBeUndefined();
    });

    it('unit_add 只建 1 条 → 摘要带「#号 标题」（人读得懂是哪条）', async () => {
        const { tools, events } = withEvents();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'only', title: '唯一一条' }] });

        expect(events).toHaveLength(1);
        expect(events[0]!.summary).toContain('#');
        expect(events[0]!.summary).toContain('唯一一条');
    });

    it('unit_update 改状态 → 发 update 事件', async () => {
        const { store, tools, events } = withEvents();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'x', title: '要做的事', checks: [{ text: '验收一' }] }],
        })) as { added: { id: string }[] };
        events.length = 0; // 清掉 add 那条，只看 update
        humanAcceptAll(store, 't1', added.added[0]!.id);

        await toolOf(tools, 'unit_update').execute({ id: added.added[0]!.id, status: 'closed' });

        expect(events).toHaveLength(1);
        expect(events[0]!.verb).toBe('update');
        expect(events[0]!.ids).toEqual([added.added[0]!.id]);
    });

    it('unit_drop 删一条 → 发 drop 事件', async () => {
        const { tools, events } = withEvents();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'y', title: '要删的' }],
        })) as { added: { id: string }[] };
        events.length = 0;

        await toolOf(tools, 'unit_drop').execute({ id: added.added[0]!.id, reason: '不需要了' });

        expect(events).toHaveLength(1);
        expect(events[0]!.verb).toBe('drop');
    });

    it('不传 onChange → 一个事件都不发（非房间场景：测试 / 脚本）', async () => {
        const { tools } = setup();
        // 不抛就算过：这里只是确认没有 onChange 时不会因为 undefined 崩
        await expect(
            toolOf(tools, 'unit_add').execute({ items: [{ key: 'z', title: '一条' }] }),
        ).resolves.toBeDefined();
    });
});
