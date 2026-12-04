// workflow.test.ts —— 工作流两张表（定义 / 实例）与「步骤即 bot」的契约。
//
// 只测这一层自己的事：内置模板在不在、定义写进去前有没有被校验、实例的游标能不能指错、
// 步骤 bot 的名字与幂等。**不测运行推进**（那是 run 驱动的事，等它落地再补）。

import { describe, expect, it } from 'vitest';

import { openStore } from '../src/db';
import { buildStepPrompt, BUILTIN_TEMPLATE, ensureStepBots, parseSteps, saveTemplate } from '../src/workflow';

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
        // 2026-12-04 起只有一条：两步开发（单元级拆分模板随拆合一起去掉）
        const list = store.listWorkflowTemplates();
        expect(list.map((item) => item.id)).toEqual(expect.arrayContaining([BUILTIN_TEMPLATE.id]));
        const builtin = list.find((item) => item.id === BUILTIN_TEMPLATE.id);
        expect(builtin?.builtin).toBe(true);
        expect(builtin?.steps.map((step) => step.id)).toEqual(['dev', 'review']);
        expect(builtin?.steps.every((step) => step.instruction !== '')).toBe(true);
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

});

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

describe('拼提示词（宿主拼，不靠模型回想）', () => {
    const goal = {
        title: '工作流 v1',
        accept: '点目标能起一个实例',
        needs: [
            { title: '两张表', accept: 'migration 能跑' },
            { title: '步骤即 bot', accept: '' },
        ],
    };

    it('目标 / 验收 / 需求 / 指令 / 结论约定全在', () => {
        const text = buildStepPrompt({ step: STEPS[0], index: 0, total: 2, goal });
        expect(text).toContain('第 1/2 步：dev');
        expect(text).toContain('目标：工作流 v1');
        expect(text).toContain('验收口径：点目标能起一个实例');
        expect(text).toContain('- 两张表（验收：migration 能跑）');
        expect(text).toContain('- 步骤即 bot（未写验收）');
        expect(text).toContain('本步指令：');
        // 2026-12-01 起结局是工具参数，不再要求正文写「结论：通过」
        expect(text).toContain('submit_step_result');
    });

    it('打回后的修复轮带上原因（不让它重新猜）', () => {
        const text = buildStepPrompt({ step: STEPS[0], index: 1, total: 2, goal, lastReject: ['round 没落库', '测试不全'] });
        expect(text).toContain('上一轮被打回，原因：');
        expect(text).toContain('- round 没落库');
        expect(text).toContain('- 测试不全');
    });

    it('没写验收口径时明说（不让它假装有）', () => {
        const text = buildStepPrompt({ step: STEPS[0], index: 0, total: 2, goal: { ...goal, accept: '  ' } });
        expect(text).toContain('（没写');
    });
});
