// workflow-progress.test.ts —— 工作流页「进度」判据（已完成 / 总数）的不变式。
//
// 起因：同一个数以前有三处各写一遍 filter，其中 `state === 'completed' && verdict === 'pass'`
// 在两步模板上是错的 —— 工作项走完 dev（第一步）就已经 completed + pass，
// 会被算成「这个工作项做完了」，进度提前跳到 2/2。现在判据收到 `progressOf()` 一处，
// 这里把规则钉住：**走完模板全部节点（进 Done 虚拟栏，lane >= steps.length）才算完成**。

import { describe, expect, it } from 'vitest';

import { progressLabel, progressOf, type ProgressUnit } from '../src/workbench/workflowProgress';

const steps = ['dev', 'review'];
const unit = (lane: number): ProgressUnit => ({ lane });

describe('progressOf（已完成 / 总数）', () => {
    it('总数 = run 状态里已有的工作项条数', () => {
        expect(progressOf(steps, [unit(0), unit(0), unit(1)]).total).toBe(3);
    });

    it('还没有工作项时是 0/0（不是空也不报错）', () => {
        expect(progressOf(steps, [])).toEqual({ done: 0, total: 0 });
    });

    it('进了 Done 栏的才算完成', () => {
        // lane 2 = steps.length：走完 dev 与 review
        expect(progressOf(steps, [unit(2), unit(1), unit(0)])).toEqual({ done: 1, total: 3 });
    });

    it('只走完第一步不算完成（lane 1 = 停在 review 栏）', () => {
        expect(progressOf(steps, [unit(1), unit(1)])).toEqual({ done: 0, total: 2 });
    });

    it('全部走完 = done 等于 total', () => {
        expect(progressOf(steps, [unit(2), unit(2)])).toEqual({ done: 2, total: 2 });
    });

    it('模板没有步骤时一个都不算完成（与 server 的 passedEveryNode 一致）', () => {
        // lane 都是 0、steps 长度也是 0 —— 不挡掉的话每项都会被算成「已完成」
        expect(progressOf([], [unit(0), unit(0)])).toEqual({ done: 0, total: 2 });
    });
});

describe('progressLabel（形式如 3/5）', () => {
    it('总数与前缀一起说清是什么数', () => {
        expect(progressLabel({ done: 3, total: 5 })).toBe('工作项 3/5');
    });

    it('一项都没有时写 0（数字不整块消失）', () => {
        expect(progressLabel({ done: 0, total: 0 })).toBe('工作项 0');
    });

    it('刚开始跑时是 0/总数，不是空白', () => {
        expect(progressLabel({ done: 0, total: 2 })).toBe('工作项 0/2');
    });
});
