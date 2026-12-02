// workflow-engine.test.ts —— 把「定义 / 实例 / 结论 / 推进」接起来跑完整一轮。
//
// 这是**集成测试**：不碰真模型、不碰网络，只把每一步的正文喂给引擎，看它把下一步交给谁。
// 覆盖用户要的那串动作：开发 → 审批 → 打回 → 修复 → 再审批 → 完成。

import { describe, expect, it } from 'vitest';

import { openStore } from '../src/db';
import { runPosition, startRun, submitStepResult } from '../src/workflow-engine';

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

describe('接起来跑一轮（开发 → 审批 → 打回 → 修复 → 通过）', () => {
    it('每一步都交给正确的 bot，打回带回原因，末步通过即 done', () => {
        const store = setup();
        const start = startRun(store, { taskId: 't1', goalId: 'g1', templateId: 'dev-review', roomId: 'room-wf-1' });
        expect(start.kind).toBe('send');
        if (start.kind !== 'send') throw new Error('应当先发给 dev');
        expect(start.stepId).toBe('dev');
        expect(start.botId).toBe(`bot-${start.runId}-dev`);
        expect(start.prompt).toContain('目标：工作流 v1');
        expect(start.prompt).toContain('- 两张表（验收：migration 能跑）');

        // dev 说通过 → 轮到 review
        const toReview = submitStepResult(store, { runId: start.runId, text: '改完了\n结论：通过' });
        expect(toReview.kind).toBe('send');
        if (toReview.kind !== 'send') throw new Error('应当轮到 review');
        expect(toReview.stepId).toBe('review');
        expect(toReview.botId).toBe(`bot-${start.runId}-review`);

        // review 打回 → 回到 dev，轮次 1，提示词里带原因
        const backToDev = submitStepResult(store, {
            runId: start.runId,
            text: 'P2 两条\n结论：打回（round 没落库；测试只盖 agent 步）',
        });
        expect(backToDev.kind).toBe('send');
        if (backToDev.kind !== 'send') throw new Error('应当打回给 dev');
        expect(backToDev.stepId).toBe('dev');
        expect(backToDev.round).toBe(1);
        expect(backToDev.prompt).toContain('上一轮被打回，原因：');
        expect(backToDev.prompt).toContain('- round 没落库');

        // dev 修完 → review；review 通过 → done
        expect(submitStepResult(store, { runId: start.runId, text: '修好了\n结论：通过' }).kind).toBe('send');
        const finished = submitStepResult(store, { runId: start.runId, text: '逐条对照\n结论：通过' });
        expect(finished.kind).toBe('done');

        const run = store.workflowRunOf(start.runId);
        expect(run?.status).toBe('done');
        expect(run?.round).toBe(1);
        // 步骤 bot 一路都在（没有重复建）
        expect(store.listBots().filter((bot) => bot.domainType === 'workflow-step')).toHaveLength(2);
    });

    it('位置查询：到哪一步、下一跳、上一跳', () => {
        const store = setup();
        const start = startRun(store, { taskId: 't1', goalId: 'g1', templateId: 'dev-review', roomId: 'r' });
        const pos = runPosition(store, start.runId);
        expect(pos).toEqual({
            status: 'running',
            cursor: 'dev',
            round: 0,
            index: 0,
            total: 2,
            next: 'review',
            previous: null,
        });
    });
});

describe('卡住的情形（不静默吞）', () => {
    it('没写结论行 → stuck，实例留在原地', () => {
        const store = setup();
        const start = startRun(store, { taskId: 't1', goalId: 'g1', templateId: 'dev-review', roomId: 'r' });
        const stuck = submitStepResult(store, { runId: start.runId, text: '改完了，但我没说结论' });
        expect(stuck.kind).toBe('stuck');
        if (stuck.kind === 'stuck') expect(stuck.reason).toContain('没写结论行');
        const run = store.workflowRunOf(start.runId);
        expect(run?.cursor).toBe('dev');
        expect(run?.status).toBe('running');
    });

    it('实例已 done 再提交 → stuck，不再推进', () => {
        const store = setup();
        const start = startRun(store, { taskId: 't1', goalId: 'g1', templateId: 'dev-review', roomId: 'r' });
        submitStepResult(store, { runId: start.runId, text: '结论：通过' });
        submitStepResult(store, { runId: start.runId, text: '结论：通过' });
        const again = submitStepResult(store, { runId: start.runId, text: '结论：通过' });
        expect(again.kind).toBe('stuck');
        if (again.kind === 'stuck') expect(again.reason).toContain('done');
    });

    it('实例不存在 → stuck 而不是抛', () => {
        const store = setup();
        expect(submitStepResult(store, { runId: 'wf-nope', text: '结论：通过' }).kind).toBe('stuck');
    });
});

describe('打回熔断（实测跑飞过：3 分钟 2138 轮）', () => {
    it('打回到 20 次 → 实例变 paused，返回 stuck 说清原因', () => {
        const store = setup();
        const start = startRun(store, { taskId: 't1', goalId: 'g1', templateId: 'dev-review', roomId: 'r' });
        let action = submitStepResult(store, { runId: start.runId, text: '结论：通过' }); // → review
        let steps = 0;
        while (action.kind !== 'stuck' && steps < 60) {
            const rejected = submitStepResult(store, { runId: start.runId, text: '结论：打回（还不行）' });
            steps += 1;
            if (rejected.kind === 'stuck') {
                action = rejected;
                break;
            }
            action = submitStepResult(store, { runId: start.runId, text: '结论：通过' }); // dev → review
            steps += 1;
        }
        expect(action.kind).toBe('stuck');
        const run = store.workflowRunOf(start.runId);
        expect(run?.status).toBe('paused');
        expect(run?.round).toBe(20);
    });
});

describe('触发即工作单元（2026-12-02）', () => {
    it('单线模板（没有 plan）启动时就建一个 w1，内容 = 启动那句话', () => {
        const store = setup();
        const start = startRun(store, {
            taskId: 't1',
            speech: '给三个文档各写一段摘要',
            templateId: 'dev-review',
            roomId: 'r-w1',
        });
        const run = store.workflowRunOf(start.runId);
        expect(run?.workSet?.status).toBe('sealed');
        expect(run?.workSet?.items).toHaveLength(1);
        expect(run?.workSet?.items[0]?.id).toBe('w1');
        expect(run?.workSet?.items[0]?.instruction).toBe('给三个文档各写一段摘要');
    });

    it('带 plan 的模板不预置单元（拆出来的才算）', () => {
        const store = setup();
        const start = startRun(store, {
            taskId: 't1',
            speech: '给三个文档各写一段摘要',
            templateId: 'unit-split',
            roomId: 'r-w1b',
        });
        expect(store.workflowRunOf(start.runId)?.workSet).toBeNull();
    });
});
