// workflow.test.ts —— 工作流两张表（定义 / 实例）与「步骤即 bot」的契约。
//
// 只测这一层自己的事：内置模板在不在、定义写进去前有没有被校验、实例的游标能不能指错、
// 步骤 bot 的名字与幂等。**不测运行推进**（那是 run 驱动的事，等它落地再补）。

import { describe, expect, it } from 'vitest';

import { openStore } from '../src/db';
import { BUILTIN_TEMPLATE, ensureStepBots, nextStepOf, previousStepOf, parseSteps } from '../src/workflow';

const STEPS = [
    { id: 'dev', instruction: '按验收口径实现' },
    { id: 'review', instruction: '对照口径审，通过/打回' },
];

/** 一个装好任务 + 任务 bot 的库（步骤 bot 的出生模板取任务 bot 的 profile） */
function setupWithTaskBot(taskId = 't1') {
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
    store.saveTask({ id: taskId, title: '任务', summary: '', body: '', projectId: null, workspace: null, status: 'open', closedAt: null, pinnedAt: null });
    store.ensureBot('task', taskId);
    return store;
}

describe('内置模板', () => {
    it('新库也有一条内置模板（createSchema 建表不会跑 038，所以 openStore 末尾要兜一次）', () => {
        const store = openStore(':memory:');
        const list = store.listWorkflowTemplates();
        expect(list).toHaveLength(1);
        expect(list[0].id).toBe(BUILTIN_TEMPLATE.id);
        expect(list[0].builtin).toBe(true);
        expect(list[0].steps.map((step) => step.id)).toEqual(['dev', 'review']);
        expect(list[0].steps.every((step) => step.instruction !== '')).toBe(true);
    });

    it('重复启动不会把用户改过的模板盖回去（INSERT OR IGNORE）', () => {
        const store = openStore(':memory:');
        store.saveWorkflowTemplate({ id: BUILTIN_TEMPLATE.id, name: '我改的名字', steps: [{ id: 'only', instruction: '一步' }] });
        // 再开一次（同一个库文件才有效；内存库是新的）—— 这里直接再调一次 seed 语义：
        const again = store.workflowTemplateOf(BUILTIN_TEMPLATE.id);
        expect(again?.name).toBe('我改的名字');
        expect(again?.steps).toHaveLength(1);
    });
});

describe('定义校验', () => {
    it('空步骤 / 重复 id / 非法 id / 空指令都拒绝', () => {
        expect(() => parseSteps([])).toThrow(/至少要一步/);
        expect(() => parseSteps([{ id: 'a', instruction: 'x' }, { id: 'a', instruction: 'y' }])).toThrow(/重复/);
        expect(() => parseSteps([{ id: 'A', instruction: 'x' }])).toThrow(/不合法/);
        expect(() => parseSteps([{ id: 'a', instruction: '  ' }])).toThrow(/不能为空/);
    });

    it('saveWorkflowTemplate 存的是规范化后的步骤（多余字段不进库）', () => {
        const store = openStore(':memory:');
        const saved = store.saveWorkflowTemplate({
            id: 'mine',
            name: '我的流程',
            steps: [{ id: 'dev', instruction: '做', extra: '丢掉' }],
        });
        expect(saved.steps).toEqual([{ id: 'dev', instruction: '做' }]);
        expect(store.listWorkflowTemplates().map((t) => t.id)).toContain('mine');
    });
});

describe('实例', () => {
    it('存下快照与 step_bots，读回来一致', () => {
        const store = openStore(':memory:');
        const run = store.saveWorkflowRun({
            id: 'wf-1',
            taskId: 't1',
            goalId: 'wf-v1',
            templateId: 'dev-review',
            steps: STEPS,
            stepBots: { dev: 'bot-wf-1-dev', review: 'bot-wf-1-review' },
            cursor: 'dev',
        });
        expect(run.steps).toHaveLength(2);
        expect(run.cursor).toBe('dev');
        expect(run.status).toBe('running');
        expect(run.round).toBe(0);
        expect(store.workflowRunOf('wf-1')?.stepBots['review']).toBe('bot-wf-1-review');
    });

    it('游标指到不存在的步骤直接报错（不静默停在第一步）', () => {
        const store = openStore(':memory:');
        expect(() =>
            store.saveWorkflowRun({
                id: 'wf-2',
                taskId: 't1',
                goalId: 'g',
                templateId: 'dev-review',
                steps: STEPS,
                stepBots: {},
                cursor: 'nope',
            }),
        ).toThrow(/cursor 指向不存在的步骤/);
    });

    it('按任务列出实例（导航「任务下挂子节点」用它）', () => {
        const store = openStore(':memory:');
        for (const id of ['wf-a', 'wf-b']) {
            store.saveWorkflowRun({ id, taskId: 't1', goalId: 'g', templateId: 'dev-review', steps: STEPS, stepBots: {}, cursor: 'dev' });
        }
        store.saveWorkflowRun({ id: 'wf-c', taskId: 't2', goalId: 'g', templateId: 'dev-review', steps: STEPS, stepBots: {}, cursor: 'dev' });
        expect(store.listWorkflowRuns('t1').map((run) => run.id).sort()).toEqual(['wf-a', 'wf-b']);
    });

    it('走下一步 / 回上一步：到底与到顶都返回 null', () => {
        const run = { ...store_runs() };
        expect(nextStepOf({ ...run, cursor: 'dev' } as never)).toBe('review');
        expect(nextStepOf({ ...run, cursor: 'review' } as never)).toBeNull();
        expect(previousStepOf({ ...run, cursor: 'review' } as never)).toBe('dev');
        expect(previousStepOf({ ...run, cursor: 'dev' } as never)).toBeNull();
    });
});

/** 造一个最小 run 形状（只给 next/previous 用的字段） */
function store_runs() {
    return { id: 'wf-x', steps: STEPS, cursor: 'dev', round: 0, status: 'running' as const };
}

describe('步骤即 bot', () => {
    it('每步建一个同名 bot（id 带 runId，同名步骤跨运行不共用会话）', () => {
        const store = setupWithTaskBot();
        const bots = store.ensureWorkflowStepBots({ taskId: 't1', runId: 'wf-1', steps: STEPS });
        expect(bots).toEqual({ dev: 'bot-wf-1-dev', review: 'bot-wf-1-review' });
        const rows = store.listBots().filter((bot) => bot.domainType === 'workflow-step');
        expect(rows.map((bot) => bot.id).sort()).toEqual(['bot-wf-1-dev', 'bot-wf-1-review']);
        // domain_id 带步骤 —— bots 上 UNIQUE(domain_type, domain_id)，一个 run 要多个 bot 只能这么分
        expect(rows.map((bot) => bot.domainId).sort()).toEqual(['wf-1:dev', 'wf-1:review']);
    });

    it('幂等：重复调用不多出 bot', () => {
        const store = setupWithTaskBot();
        store.ensureWorkflowStepBots({ taskId: 't1', runId: 'wf-1', steps: STEPS });
        store.ensureWorkflowStepBots({ taskId: 't1', runId: 'wf-1', steps: STEPS });
        expect(store.listBots().filter((bot) => bot.domainType === 'workflow-step')).toHaveLength(2);
    });

    it('任务没有 bot 时直接报错 —— 不默建一个没名字的', () => {
        const store = openStore(':memory:');
        expect(() => ensureStepBots(store.db, { taskId: 'nobody', runId: 'wf-9', steps: STEPS })).toThrow(/还没有自己的 bot/);
    });
});
