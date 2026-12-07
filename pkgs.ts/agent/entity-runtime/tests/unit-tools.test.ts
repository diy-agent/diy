// unit-tools.test.ts —— 任务「需求账本树」的 agent 工具（`unit_*`）：长树、改条目、真删 + 留痕。
//
// 只测这一层自己的契约：id 分配、树形（parent）、状态推进、事件落点。
// board 的推导（ready / 母项派生）在 `units.test.ts`，不在这里重复。
//
// 2026-11-25 裁：账本不记执行规划 —— 依赖边（`unit_link`）与交付批次（`batch_*`）整体删掉，
// 所以这里也不再有用例去钉「挡环」「批次阶段」那些行为；工具面从 12 个降到 6 个。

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
        expect(names.sort()).toEqual(['unit_add', 'unit_drop', 'unit_get', 'unit_history', 'unit_list', 'unit_update']);
    });

    it('unit_add：key 只是**本批别名**，真 id 由系统分配（u1 / u2…）；同批任意项都能当 parent', async () => {
        const { tools } = setup();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'leaf', title: '先写出来的那条', parent: 'dom' },
                { key: 'dom', title: '母项' },
            ],
        })) as { added: Array<{ id: string; title: string; parent: string | null }>; ready: string[] };

        // 2026-12-01：身份 = `uN`（与 `#N` 同源），key 只在本批里当别名
        expect(added.added).toEqual([
            { id: 'u1', number: 1, key: 'leaf', title: '先写出来的那条', parent: 'u2' },
            { id: 'u2', number: 2, key: 'dom', title: '母项', parent: null },
        ]);
        // 母项不执行 → 只有叶子能挑
        expect(added.ready).toEqual(['u1']);
    });

    it('一堆平铺的顶层（没有 parent）会提醒拆母项', async () => {
        const { tools } = setup();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', title: 'A' },
                { key: 'b', title: 'B' },
                { key: 'c', title: 'C' },
                { key: 'd', title: 'D' },
            ],
        })) as { warning?: string };
        expect(added.warning).toMatch(/平铺/);

        // 有母项就不提醒
        const hosted = await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'dom2', title: '母项' },
                { key: 'e', title: 'E', parent: 'dom2' },
            ],
        });
        expect((hosted as { warning?: string }).warning).toBeUndefined();
    });

    it('树形：母项不进 ready，缩进就是层级；树里没有「等谁」这种排期信息', async () => {
        const { tools } = setup();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'dom', title: '取消语义' },
                { key: 'a', title: 'A', parent: 'dom', accept: '有单测' },
                { key: 'b', title: 'B', parent: 'dom', accept: '有单测' },
            ],
        })) as { ready: string[] };
        // 两条叶子都能挑：账本不定先后
        expect(added.ready).toEqual(['u2', 'u3']);

        const listing = (await toolOf(tools, 'unit_list').execute({})) as { tree: string[] };
        // 行首带**号**（`#1`）：模型对人复述时用「标题（#1）」，slug 只进工具参数（2026-12-01）
        expect(listing.tree).toEqual(['- [ ] #1 取消语义 (u1)', '  - [>] #2 A (u2)', '  - [>] #3 B (u3)']);
    });

    it('工具面没有「追加进展」的入口：update 只认需求字段（进展归 journal）', async () => {
        // 用户 2026-11-26：账本被当成 log 的嫌疑，一半来自「什么都能往里写」。
        // 这里钉住入口本身：unit_update 的入参里**没有** note / comment / progress / log 这类字段，
        // 想记进展只能写 journal（那不是账本）。加字段的人会被这条测试拦住。
        const { tools } = setup();
        const update = toolOf(tools, 'unit_update') as unknown as { inputSchema: { shape: Record<string, unknown> } };
        expect(Object.keys(update.inputSchema.shape).sort()).toEqual([
            'accept',
            'body',
            'id',
            'parent',
            'status',
            'title',
        ]);
        for (const forbidden of ['note', 'comment', 'progress', 'log', 'update', 'latest', 'changes']) {
            expect(Object.keys(update.inputSchema.shape)).not.toContain(forbidden);
        }
    });

    // ── 只有两层（2026-11-27 用户裁）──────────────────────────────────
    //
    // 生产库 153 条 unit 里 `kind = 'step'` 一条都没被用过 ⇒ 步骤层退役，账本固定
    // 「目标（顶层）→ 需求（一层子）」。下面四条钉住这条形状：往深了挂会被拒，
    // 而不是靠提示词劝。

    it('unit_add：parent 指向非顶层条目被拒（三层不成立）', async () => {
        const { tools } = setup();
        // key 只是批内别名；跨批引用要用**真 id**（u1 目标 / u2 需求）
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'goal', title: '导出能用' },
                { key: 'req', title: '点一下真落文件', parent: 'goal' },
            ],
        });
        await expect(
            toolOf(tools, 'unit_add').execute({ items: [{ key: 'deep', title: '再深一层', parent: 'u2' }] }),
        ).rejects.toThrow(/只有两层/);
    });

    it('unit_add：同一批里互相挂（A 挂 B、B 挂 A）也被拒', async () => {
        const { tools } = setup();
        await expect(
            toolOf(tools, 'unit_add').execute({
                items: [
                    { key: 'a', title: 'A', parent: 'b' },
                    { key: 'b', title: 'B', parent: 'a' },
                ],
            }),
        ).rejects.toThrow(/只有两层/);
    });

    it('unit_add：parent 指向一个不存在的 key 直接报错（不静默当顶层）', async () => {
        const { tools } = setup();
        await expect(
            toolOf(tools, 'unit_add').execute({ items: [{ key: 'x', title: 'X', parent: 'nope' }] }),
        ).rejects.toThrow(/不存在/);
    });

    it('unit_update：已经有子项的目标不能再挂到别人下面', async () => {
        const { tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'g1', title: '目标一' },
                { key: 'g2', title: '目标二' },
                { key: 'r1', title: '需求一', parent: 'g1' },
            ],
        });
        await expect(toolOf(tools, 'unit_update').execute({ id: 'u1', parent: 'u2' })).rejects.toThrow(/只有两层/);
    });

    it('一个目标下超过 7 条需求时给软提示（不硬拦）', async () => {
        const { tools } = setup();
        const goal = (await toolOf(tools, 'unit_add').execute({ items: [{ key: 'g', title: '太满的目标' }] })) as {
            added: Array<{ id: string }>;
        };
        const goalId = goal.added[0]?.id ?? 'u1';
        for (let i = 1; i <= 8; i += 1) {
            const res = (await toolOf(tools, 'unit_add').execute({
                items: [{ key: `r${String(i)}`, title: `需求 ${String(i)}`, parent: goalId, accept: '有单测' }],
            })) as { hint?: string };
            if (i < 8) expect(res.hint).toBeUndefined();
            else expect(res.hint).toMatch(/超过 7 条/);
        }
    });

    it('unit_add 自动盖「来自哪句话」（宿主给的触发消息），模型不用也不能填', async () => {
        const { tools } = setup('t1', { sourceOf: () => 'u-mwwtvgiy-7' });
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'a', title: '导出可用', accept: '点一下真落文件' }],
        })) as { added: Array<{ id: string }> };
        const got = (await toolOf(tools, 'unit_get').execute({ id: added.added[0]!.id })) as { source: string };
        expect(got.source).toBe('u-mwwtvgiy-7');
    });

    it('目标不能直接推状态（由需求派生）', async () => {
        const { tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'dom', title: '目标' },
                { key: 'a', title: 'A', parent: 'dom' },
            ],
        });
        await expect(toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'done' })).rejects.toThrow(/是目标/);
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

    it('update 推状态：doing / done 只影响自己那一格（不再牵动别的条目）', async () => {
        const { tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'a', title: 'a' },
                { key: 'b', title: 'b' },
            ],
        });

        await toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'doing' });
        const listing = (await toolOf(tools, 'unit_list').execute({})) as {
            doing: Array<{ id: string }>;
            ready: Array<{ id: string }>;
        };
        expect(listing.doing.map((item) => item.id)).toEqual(['u1']);
        // b 一直都能挑：账本里没有「a 没做完所以 b 不能做」
        expect(listing.ready.map((item) => item.id)).toEqual(['u2']);

        const done = (await toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'done' })) as { ready: string[] };
        expect(done.ready).toEqual(['u2']);
    });

    it('unit_drop 真删，母项的子提升到它的位置；事件里留下 title + reason', async () => {
        const { store, tools } = setup();
        await toolOf(tools, 'unit_add').execute({
            items: [
                { key: 'dom', title: '母项' },
                { key: 'a', title: 'A', parent: 'dom' },
            ],
        });
        const dropped = (await toolOf(tools, 'unit_drop').execute({
            id: 'u1',
            reason: '这层分得太细，不需要母项了',
        })) as { promoted: string[] };
        expect(dropped.promoted).toEqual(['u2']);
        expect(store.listUnits('t1').map((unit) => unit.id)).toEqual(['u2']);
        // 子还在，并且升成顶层（不连带删除）
        expect(store.unitOf('t1', 'u2')?.parent).toBeNull();

        const removal = store.eventsOf('t1', 'task.unit.').find((event) => event.event === 'task.unit.dropped');
        expect(removal?.data).toMatchObject({ id: 'u1', title: '母项', reason: '这层分得太细，不需要母项了' });
    });

    it('unit_get 给全文；unit_history 按新→旧列事件', async () => {
        const { tools } = setup();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'a', title: 'a', body: '验收：测试全绿' }] });
        await toolOf(tools, 'unit_update').execute({ id: 'u1', status: 'done' });

        const got = (await toolOf(tools, 'unit_get').execute({ id: 'u1' })) as { body: string; status: string };
        expect(got.body).toBe('验收：测试全绿');
        expect(got.status).toBe('done');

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
                { key: 'a', title: '目标' },
                { key: 'b', title: '需求一', parent: 'a' },
                { key: 'c', title: '需求二', parent: 'a' },
            ],
        });

        expect(events).toHaveLength(1);
        expect(events[0]!.verb).toBe('add');
        expect(events[0]!.ids).toHaveLength(3);
        expect(events[0]!.summary).toContain('3 条');
    });

    it('unit_add 只建 1 条 → 摘要带「#号 标题」（人读得懂是哪条）', async () => {
        const { tools, events } = withEvents();
        await toolOf(tools, 'unit_add').execute({ items: [{ key: 'only', title: '唯一一条' }] });

        expect(events).toHaveLength(1);
        expect(events[0]!.summary).toContain('#');
        expect(events[0]!.summary).toContain('唯一一条');
    });

    it('unit_update 改状态 → 发 update 事件', async () => {
        const { tools, events } = withEvents();
        const added = (await toolOf(tools, 'unit_add').execute({
            items: [{ key: 'x', title: '要做的事' }],
        })) as { added: { id: string }[] };
        events.length = 0; // 清掉 add 那条，只看 update

        await toolOf(tools, 'unit_update').execute({ id: added.added[0]!.id, status: 'done' });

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
