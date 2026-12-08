// flowStageText.test.ts —— 阶段语义的人话（##46 a4，2026-12-07）。
//
// 锁的是用户报的那件事：「review / verify 在界面上看不出是人还是 bot，以为是 bug」。
// 根因是 spec 可改 —— 不同版本真的把 review / verify 的执行者换过（`~/.diy2/flow/specs`
// 的 v1/v2/v3 三份都在盘上）。所以那两句话**不能写死**，只能从 `executor` 派生。
//
// 验收判据（用户原话）：不看 spec 源码，从 run 页就能说出
//   「review 等人评审 / verify 是 bot 自动验证」。
//
// 2026-12-08 改：入参从 `actor + advance` 两个散字段收敛成一个 `executor`
// 判别式联合（`action` 并入 `human`，`advance` 由 `type` 推导，两个都不再有）。

import { describe, expect, it } from 'vitest';

import type { StageExecutor } from '@diy-agent/entity-runtime';

import { relativeTimeText, stageNowText, stageSemantics } from '../src/workbench/flowStageText';

/** 缺省 `use` 不写 = owner（复用 room 的工作流助手） */
const bot: StageExecutor = { type: 'bot', data: { instruction: '做' } };
const botNew: StageExecutor = { type: 'bot', data: { use: 'new', instruction: '做' } };
const human: StageExecutor = { type: 'human' };
const end: StageExecutor = { type: 'end' };

describe('阶段语义：谁在做 · 要不要等你（a4）', () => {
    it('bot → 说清是 bot 自己跑，不用人点', () => {
        const s = stageSemantics(bot);
        expect(s.sentence).toContain('bot');
        expect(s.sentence).toContain('自己');
        expect(s.advanceText).toBe('干完自己进下一段');
    });

    it('bot 且 use: new → 说得出这是专建的（不是复用 owner）', () => {
        expect(stageSemantics(botNew).who).toBe('bot（专属）');
        expect(stageSemantics(bot).who).toBe('bot 自动');
    });

    it('human → 说清是人来做、人点才走（「review 等人评审」）', () => {
        const s = stageSemantics(human);
        expect(s.who).toBe('等你动手');
        expect(s.advanceText).toBe('你不点它就不动');
        expect(s.sentence).toContain('等你动手');
    });

    it('end → 终点：不装成一段要执行的工作', () => {
        const s = stageSemantics(end);
        expect(s.who).toBe('终点');
        expect(s.sentence).toContain('完成');
    });
});

describe('当前这一步在等什么（run 页那两句话）', () => {
    it('review 是人阶段 → 「等你动手 + 看完点通过」', () => {
        const text = stageNowText({ name: '评审', executor: human, status: 'running' });
        expect(text).toContain('评审');
        expect(text).toContain('等你动手');
        expect(text).toContain('通过并继续');
    });

    it('verify 是 bot 阶段 → 「bot 自动在做」，不出现「等你」', () => {
        const text = stageNowText({ name: '验证', executor: bot, status: 'running', latestStatus: 'running' });
        expect(text).toContain('验证');
        expect(text).toContain('bot 自动');
        expect(text).not.toContain('等你');
    });

    it('失败 / 被打回要说清（别让人以为还在跑）', () => {
        expect(stageNowText({ name: '评审', executor: bot, status: 'running', latestStatus: 'failed' })).toContain(
            '失败',
        );
        expect(stageNowText({ name: '评审', executor: bot, status: 'running', latestStatus: 'rejected' })).toContain(
            '打回',
        );
    });

    it('终态不撒谎：完成 / 取消不写成「等你处理」', () => {
        expect(stageNowText({ name: '评审', executor: human, status: 'completed' })).toContain('已完成');
        expect(stageNowText({ name: '评审', executor: human, status: 'cancelled' })).toContain('已取消');
    });

    it('终点说得清「走到这里就完成」，不说「等人点下一步」', () => {
        const text = stageNowText({ name: '结束', executor: end, status: 'running' });
        expect(text).toContain('终点');
        expect(text).not.toContain('下一步');
    });
});

describe('「上次活动 N 分钟前」的时长说法（a3 的那句话）', () => {
    it('分档：刚刚 / 不到 1 分钟 / N 分钟 / N 小时 / N 天', () => {
        expect(relativeTimeText(0)).toBe('刚刚');
        expect(relativeTimeText(3_000)).toBe('刚刚');
        expect(relativeTimeText(30_000)).toBe('不到 1 分钟');
        expect(relativeTimeText(4 * 60_000)).toBe('4 分钟');
        expect(relativeTimeText(3 * 3600_000)).toBe('3 小时');
        expect(relativeTimeText(50 * 3600_000)).toBe('2 天');
    });

    it('负数 / NaN 不给假数（宁可说「刚刚」也不说「-1 分钟」）', () => {
        expect(relativeTimeText(-5000)).toBe('刚刚');
    });
});
