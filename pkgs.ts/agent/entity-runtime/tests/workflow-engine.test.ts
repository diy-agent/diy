// workflow-engine.test.ts —— 启动一次运行：建实例、建步骤 bot、平铺工作项。
//
// 2026-12-04 简化后引擎只干这一件事（推进在 server 的 tick 里，见 apps/diy2/tests/workflow-host.test.ts）。
// 这里钉的是：工作项怎么来（显式 units / speech 按行拆）、空输入报错、快照与 bot 名字对得上。

import { describe, expect, it } from 'vitest';

import { openStore } from '../src/db';
import { goalFactsOf, itemsOf, runPosition, startRun } from '../src/workflow-engine';

/** 一个装了任务 bot + 一个目标 + 两条需求的库 */
function setup() {
    const store = openStore(':memory:');
    store.upsertBotProfile({
        id: 'profile-task',
        type: 'task',
        name: '任务助手',
        color: '#c084fc',
        instructions: '',
        modelKey: null,
        reasoningEffort: null,
        createdAt: 1,
        updatedAt: 1,
    });
    store.saveTask({
        id: 't1',
        title: '任务',
        summary: '',
        body: '',
        projectId: null,
        workspace: null,
        status: 'open',
        closedAt: null,
        pinnedAt: null,
    });
    store.ensureBot('task', 't1');
    store.saveUnit({
        taskId: 't1',
        id: 'g1',
        allowNewId: true,
        title: '工作流 v1',
        body: '',
        accept: '点目标能起一个实例，自己跑完一轮',
        source: '',
        status: 'open',
        parent: null,
    });
    store.saveUnit({
        taskId: 't1',
        id: 'n1',
        allowNewId: true,
        title: '两张表',
        body: '',
        accept: 'migration 能跑',
        source: '',
        status: 'open',
        parent: 'g1',
    });
    return store;
}

describe('itemsOf（工作项怎么来）', () => {
    it('speech 按换行拆：多行 = 多个工作项，空行跳过', () => {
        expect(itemsOf({ speech: '甲\n\n乙\n  ' }).map((item) => item.title)).toEqual(['甲', '乙']);
        expect(itemsOf({ speech: '甲\n乙' }).map((item) => item.id)).toEqual(['w1', 'w2']);
    });

    it('显式 units 优先于 speech', () => {
        expect(itemsOf({ units: ['只有这条'], speech: '被忽略' }).map((item) => item.title)).toEqual(['只有这条']);
    });

    it('对象形式（bot 的 start_workflow）：标题与指令分开，id 自动 w1..wN', () => {
        const items = itemsOf({
            units: [
                { title: '登录页', instruction: '实现登录页' },
                { title: '登录后端', instruction: '实现 /login 接口' },
            ],
        });
        expect(items.map((item) => item.id)).toEqual(['w1', 'w2']);
        expect(items[0]).toMatchObject({ title: '登录页', instruction: '实现登录页' });
        expect(items[1]).toMatchObject({ title: '登录后端', instruction: '实现 /login 接口' });
    });

    it('长行标题截断，指令保留原文', () => {
        const long = 'x'.repeat(80);
        const [item] = itemsOf({ units: [long] });
        expect(item?.title.length).toBeLessThan(long.length);
        expect(item?.instruction).toBe(long);
    });
});

describe('startRun', () => {
    it('建实例 + 步骤 bot，游标停在第一步', () => {
        const store = setup();
        const started = startRun(store, {
            taskId: 't1',
            goalId: 'g1',
            speech: '做甲',
            templateId: 'dev-review',
            roomId: 'room-wf-1',
        });
        const run = store.workflowRunOf(started.runId);
        expect(run?.status).toBe('running');
        expect(run?.cursor).toBe('dev');
        expect(run?.items.map((item) => item.title)).toEqual(['做甲']);
        expect(run?.stepBots['dev']).toBe(`bot-${started.runId}-dev`);
        expect(run?.stepBots['review']).toBe(`bot-${started.runId}-review`);

        const position = runPosition(store, started.runId);
        expect(position?.index).toBe(0);
        expect(position?.total).toBe(2);
    });

    it('多工作项一次建好（启动时手给 N 条）', () => {
        const store = setup();
        const started = startRun(store, {
            taskId: 't1',
            units: ['甲', '乙', '丙'],
            templateId: 'dev-review',
            roomId: 'room-wf-1',
        });
        expect(store.workflowRunOf(started.runId)?.items).toHaveLength(3);
    });

    it('没有输入直接报错（不建一个空跑的实例）', () => {
        const store = setup();
        expect(() =>
            startRun(store, { taskId: 't1', templateId: 'dev-review', roomId: 'room-wf-1' }),
        ).toThrow(/需要一个输入/);
    });

    it('目标侧事实（标题 / 验收 / 需求）仍从账本读', () => {
        const store = setup();
        const facts = goalFactsOf(store, 't1', 'g1');
        expect(facts.title).toBe('工作流 v1');
        expect(facts.needs.map((need) => need.title)).toEqual(['两张表']);
    });
});
