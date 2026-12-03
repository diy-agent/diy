// workflow-blocked.test.ts —— 「卡住」判据不变式（2026-12-03）。
//
// 起因：用户看到横幅「卡住（1）w1 · review 超时」而卡片显示「已完成」。
// 根因是两处各自 filter：横幅看「stepRuns 里有没有 failed」（append-only 历史，永不消失），
// 卡片看「该单元最后一条」。现在判据收到 `blockedOf()` 一处，这里把规则钉住。

import { describe, expect, it } from 'vitest';

import { blockedOf, type WorkflowStatus } from '../src/workbench/workflowRun';

function statusOf(overrides: Partial<WorkflowStatus> = {}): WorkflowStatus {
    return {
        runId: 'wf-x',
        roomId: 'room-x',
        status: 'running',
        cursor: 'review',
        round: 0,
        steps: ['dev', 'review'],
        stepDefs: [],
        scopes: ['item', 'item'],
        templateId: 'dev-review',
        index: 1,
        items: [],
        stepRuns: [],
        ...overrides,
    } as WorkflowStatus;
}

const run = (input: {
    id: string;
    nodeId: string;
    unitId?: string | null;
    status: string;
    createdAt: number;
    reason?: string;
}) => ({
    id: input.id,
    nodeId: input.nodeId,
    unitId: input.unitId === undefined ? 'w1' : input.unitId,
    status: input.status,
    output: null,
    attempts: input.reason === undefined ? [] : [{ at: input.createdAt, reason: input.reason }],
    input: null,
    finishedAt: null,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
});

describe('blockedOf：未结的失败才算卡住', () => {
    it('失败之后又被重试成功 → 不算卡住', () => {
        const data = statusOf({
            stepRuns: [
                run({ id: 'r1', nodeId: 'review', status: 'failed', createdAt: 1, reason: '超时（5 分钟没有收尾）' }),
                run({ id: 'r2', nodeId: 'review', status: 'completed', createdAt: 2 }),
            ],
        });
        expect(blockedOf(data)).toEqual([]);
    });

    it('最新一条真是失败 → 算卡住，带原因', () => {
        const data = statusOf({
            stepRuns: [
                run({ id: 'r1', nodeId: 'review', status: 'completed', createdAt: 1 }),
                run({ id: 'r2', nodeId: 'review', status: 'failed', createdAt: 2, reason: '这一轮没有交结论' }),
            ],
        });
        const blocked = blockedOf(data);
        expect(blocked).toHaveLength(1);
        expect(blocked[0]?.nodeId).toBe('review');
        expect(blocked[0]?.reason).toContain('没有交结论');
    });

    it('不同节点各自算：dev 失败、review 成功 → 只有 dev 卡住', () => {
        const data = statusOf({
            stepRuns: [
                run({ id: 'r1', nodeId: 'dev', status: 'failed', createdAt: 1, reason: '失败' }),
                run({ id: 'r2', nodeId: 'review', status: 'completed', createdAt: 2 }),
            ],
        });
        expect(blockedOf(data).map((item) => item.nodeId)).toEqual(['dev']);
    });

    it('run 已是终态（completed / cancelled）→ 一条都不挂', () => {
        for (const status of ['completed', 'cancelled']) {
            const data = statusOf({
                status,
                stepRuns: [run({ id: 'r1', nodeId: 'review', status: 'failed', createdAt: 1, reason: '历史失败' })],
            });
            expect(blockedOf(data)).toEqual([]);
        }
    });

    it('run 级记录（unitId=null）不进横幅', () => {
        const data = statusOf({
            stepRuns: [run({ id: 'r1', nodeId: 'agg', unitId: null, status: 'failed', createdAt: 1, reason: '汇总失败' })],
        });
        expect(blockedOf(data)).toEqual([]);
    });
});
