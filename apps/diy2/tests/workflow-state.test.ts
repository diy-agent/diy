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

const snap = (input: {
    status?: string;
    stepRuns?: StepRunLike[];
    items?: typeof items;
    steps?: string[];
}) =>
    snapshotOf({
        status: input.status ?? 'running',
        steps: input.steps ?? steps,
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

describe('snapshotOf：需求状态（需求批次）', () => {
    const requirements = [
        { id: 'r1', title: '显示总数', accept: '能看到 total' },
        { id: 'r2', title: '显示完成数', accept: '数字随状态变' },
    ];
    const itemsWithCovers = [
        { id: 'w1', title: '加总数', covers: ['r1'] },
        { id: 'w2', title: '加完成数', covers: ['r2'] },
    ];

    it('覆盖它的工作项全部 pass → met；只跑了一半 → doing', () => {
        const result = snapshotOf({
            status: 'running',
            steps,
            requirements,
            items: itemsWithCovers,
            stepRuns: [
                run({ id: 'r1a', nodeId: 'dev', status: 'completed', createdAt: 1, verdict: 'pass' }),
                run({ id: 'r1b', nodeId: 'review', status: 'completed', createdAt: 2, verdict: 'pass' }),
                run({ id: 'r2a', nodeId: 'dev', status: 'completed', createdAt: 3, verdict: 'pass' }),
            ],
        });
        expect(result.requirements.map((need) => [need.id, need.state])).toEqual([
            ['r1', 'met'],
            ['r2', 'doing'],
        ]);
        expect(result.requirements[0]?.coveredBy).toEqual([{ unitId: 'w1', state: 'completed' }]);
    });

    it('覆盖项失败 / 人放弃 → rejected / dropped', () => {
        const result = snapshotOf({
            status: 'running',
            steps,
            requirements: [{ ...requirements[0]!, dropped: true }, requirements[1]!],
            items: [
                { id: 'w1', title: '加总数', covers: ['r1'], dropped: true },
                { id: 'w2', title: '加完成数', covers: ['r2'] },
            ],
            stepRuns: [run({ id: 'r1', nodeId: 'dev', status: 'failed', createdAt: 1, unitId: 'w2', reason: '超时' })],
        });
        expect(result.requirements.map((need) => [need.id, need.state])).toEqual([
            ['r1', 'dropped'],
            ['r2', 'rejected'],
        ]);
    });

    it('人打回一条需求：即使工作项在重做，也显示 rejected（不是 doing）', () => {
        const result = snapshotOf({
            status: 'running',
            steps,
            requirements: [{ ...requirements[0]!, verdict: 'reject' }, requirements[1]!],
            items: itemsWithCovers,
            // w1 被重置成 queued 正在重做
            stepRuns: [run({ id: 'r1', nodeId: 'dev', status: 'queued', createdAt: 1, verdict: 'pass' })],
        });
        expect(result.requirements[0]?.state).toBe('rejected');
        expect(result.requirements[0]?.verdict).toBe('reject');
    });

    it('一个工作项 covers 多条需求：它 pass 时两条一起 met', () => {
        const result = snapshotOf({
            status: 'awaiting',
            steps,
            requirements,
            items: [{ id: 'w1', title: '一起改', covers: ['r1', 'r2'] }],
            stepRuns: [
                run({ id: 'a', nodeId: 'dev', status: 'completed', createdAt: 1, verdict: 'pass' }),
                run({ id: 'b', nodeId: 'review', status: 'completed', createdAt: 2, verdict: 'pass' }),
            ],
        });
        expect(result.requirements.every((need) => need.state === 'met')).toBe(true);
        expect(result.phase).toBe('awaiting');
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

    it('只过了一半节点 → 停在最后一个过的节点，不进 Done', () => {
        const result = snap({
            stepRuns: [run({ id: 'r1', nodeId: 'dev', status: 'completed', createdAt: 1, verdict: 'pass' })],
        });
        const unit = result.units[0];
        expect(unit?.state).toBe('completed');
        expect(unit?.lane).toBe(0);
    });

    it('还没开始 → queued，画在第一栏', () => {
        const result = snap({});
        expect(result.units[0]?.state).toBe('queued');
        expect(result.units[0]?.lane).toBe(0);
    });

    it('当前步：最近一条 running 的 (节点, 单元)', () => {
        const result = snap({
            stepRuns: [run({ id: 'r1', nodeId: 'dev', status: 'running', createdAt: 1 })],
        });
        expect(result.current).toEqual({ nodeId: 'dev', unitId: 'w1' });
    });
});
