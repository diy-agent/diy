// workflow-state.test.ts —— 工作流状态派生的不变式（2026-12-03）。
//
// 起因：用户看到横幅「卡住（1）w1 · review 超时」而卡片显示「已完成」。
// 根因是同一个事实有两处 filter（横幅看历史、卡片看最新）。现在派生收到 server 的
// `snapshotOf()` 一处，这里把规则钉住 —— 包括「UI 不再算」这一点：
// 任何界面都只读它的输出。

import { describe, expect, it } from 'vitest';

import { snapshotOf, type StepRunLike } from '../server/workflow-state';

const run = (input: {
    id: string;
    nodeId: string;
    unitId?: string | null;
    status: string;
    createdAt: number;
    reason?: string;
    verdict?: 'pass' | 'reject';
}): StepRunLike => ({
    id: input.id,
    nodeId: input.nodeId,
    unitId: input.unitId === undefined ? 'w1' : input.unitId,
    status: input.status,
    output: input.verdict === undefined ? null : { value: { verdict: input.verdict } },
    attempts: input.reason === undefined ? [] : [{ at: input.createdAt, reason: input.reason }],
    createdAt: input.createdAt,
});

const items = [{ id: 'w1', title: '改图标' }];
const steps = ['dev', 'review'];
const scopes: Array<'batch' | 'item'> = ['item', 'item'];

const snap = (input: {
    status?: string;
    stepRuns?: StepRunLike[];
    items?: typeof items;
    scopes?: Array<'batch' | 'item'>;
}) =>
    snapshotOf({
        status: input.status ?? 'running',
        steps,
        scopes: input.scopes ?? scopes,
        items: input.items ?? items,
        stepRuns: input.stepRuns ?? [],
    });

describe('snapshotOf：卡住 = 未结的失败', () => {
    it('失败之后又被重试成功 → 不算卡住', () => {
        const result = snap({
            stepRuns: [
                run({ id: 'r1', nodeId: 'review', status: 'failed', createdAt: 1, reason: '超时' }),
                run({ id: 'r2', nodeId: 'review', status: 'completed', createdAt: 2, verdict: 'pass' }),
            ],
        });
        expect(result.blocked).toEqual([]);
    });

    it('最新一条真是失败 → 算卡住，带原因', () => {
        const result = snap({
            stepRuns: [
                run({ id: 'r1', nodeId: 'review', status: 'completed', createdAt: 1, verdict: 'pass' }),
                run({ id: 'r2', nodeId: 'review', status: 'failed', createdAt: 2, reason: '这一轮没有交结论' }),
            ],
        });
        expect(result.blocked).toHaveLength(1);
        expect(result.blocked[0]?.reason).toContain('没有交结论');
    });

    it('run 终态（completed / cancelled）→ 一条都不挂', () => {
        for (const status of ['completed', 'cancelled']) {
            const result = snap({
                status,
                stepRuns: [run({ id: 'r1', nodeId: 'review', status: 'failed', createdAt: 1, reason: '历史失败' })],
            });
            expect(result.blocked).toEqual([]);
        }
    });
});

describe('snapshotOf：单元状态 = 该单元最后一条执行', () => {
    it('最后一条 completed 且走完全部节点 → 进 Done 栏（lane = steps.length）', () => {
        const result = snap({
            stepRuns: [
                run({ id: 'r1', nodeId: 'dev', status: 'completed', createdAt: 1, verdict: 'pass' }),
                run({ id: 'r2', nodeId: 'review', status: 'completed', createdAt: 2, verdict: 'pass' }),
            ],
        });
        const unit = result.units[0];
        expect(unit?.state).toBe('completed');
        expect(unit?.verdict).toBe('pass');
        expect(unit?.lane).toBe(steps.length);
    });

    it('单元在所有「逐项节点」上通过就进 Done 栏（不等 run 级汇总节点）', () => {
        const result = snapshotOf({
            status: 'completed',
            steps: ['plan', 'dev', 'review', 'agg'],
            scopes: ['batch', 'item', 'item', 'batch'],
            items,
            stepRuns: [
                run({ id: 'r1', nodeId: 'dev', status: 'completed', createdAt: 1, verdict: 'pass' }),
                run({ id: 'r2', nodeId: 'review', status: 'completed', createdAt: 2, verdict: 'pass' }),
            ],
        });
        const unit = result.units[0];
        expect(unit?.state).toBe('completed');
        // Done 虚拟栏 = steps.length（agg 是 run 级节点，单元永远不会有它的记录）
        expect(unit?.lane).toBe(4);
    });

    it('还没开始 → queued，画在第一个逐项栏', () => {
        const result = snap({ scopes: ['batch', 'item'] });
        expect(result.units[0]?.state).toBe('queued');
        expect(result.units[0]?.lane).toBe(1);
    });

    it('当前步：最近一条 running 的 (节点, 单元)', () => {
        const result = snap({
            stepRuns: [run({ id: 'r1', nodeId: 'dev', status: 'running', createdAt: 1 })],
        });
        expect(result.current).toEqual({ nodeId: 'dev', unitId: 'w1' });
    });
});
