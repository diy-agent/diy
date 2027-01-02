// bot 相位 —— 穷举三个输入的组合，钉住「谁排在前面」与「哪些结局要你管」。
//
// 这张表取代了 `server/app.ts` 里那条 if 链（用户 2026-11-29：bot 就是轮次关系，
// 不该自己再有一套状态）。之前的病是：同一个优先级在两处各写一遍，`chat.list.broken`
// 用「outcome !== done」、`BotRow.state` 用优先级链 —— 两边都对但没人写清为什么不同。

import { describe, expect, it } from 'vitest';

import {
    botPhaseOf,
    needsAttentionOutcome,
    needsInterventionOutcome,
    outcomeClassOf,
    type BotOutcome,
} from '@diy-agent/protocol';

const OUTCOMES: Array<BotOutcome | undefined> = [
    undefined,
    'done',
    'truncated',
    'max-steps',
    'filtered',
    'tool-mismatch',
    'failed',
    'interrupted',
];

describe('轮次结局 → 各类', () => {
    it('正常 / 人按停 / 可继续 / 待干预 / 失败，各归各位', async () => {
        expect(outcomeClassOf(undefined)).toBe('ok');
        expect(outcomeClassOf('done')).toBe('ok');
        expect(outcomeClassOf('interrupted')).toBe('user-stopped');
        expect(outcomeClassOf('truncated')).toBe('resumable');
        // 撞步数上限不是「可续的截断」：活没干完 → 异常/待干预，要人响应才消解
        expect(outcomeClassOf('max-steps')).toBe('needs-intervention');
        expect(outcomeClassOf('filtered')).toBe('failure');
        expect(outcomeClassOf('tool-mismatch')).toBe('failure');
        expect(outcomeClassOf('failed')).toBe('failure');
    });

    it('「待干预」只认撞步数上限（跨轮也要留着等人管的那一类）', async () => {
        expect(needsInterventionOutcome('max-steps')).toBe(true);
        expect(needsInterventionOutcome('truncated')).toBe(false);
        expect(needsInterventionOutcome('failed')).toBe(false);
        expect(needsInterventionOutcome('done')).toBe(false);
        expect(needsInterventionOutcome(undefined)).toBe(false);
    });

    it('「要你看」= 可继续 + 待干预 + 失败；用户自己按停的不算', async () => {
        expect(needsAttentionOutcome(undefined)).toBe(false);
        expect(needsAttentionOutcome('done')).toBe(false);
        expect(needsAttentionOutcome('interrupted')).toBe(false); // ← 这是本次修的口径
        expect(needsAttentionOutcome('truncated')).toBe(true);
        expect(needsAttentionOutcome('max-steps')).toBe(true);
        expect(needsAttentionOutcome('failed')).toBe(true);
        expect(needsAttentionOutcome('filtered')).toBe(true);
        expect(needsAttentionOutcome('tool-mismatch')).toBe(true);
    });
});

describe('席位相位（botPhaseOf）', () => {
    it('优先级 running > asking > needs-attention > idle：每个组合都穷举', async () => {
        for (const running of [true, false]) {
            for (const asking of [true, false]) {
                for (const outcome of OUTCOMES) {
                    const state = botPhaseOf({ running, asking, outcome });
                    const want = running
                        ? 'running'
                        : asking
                          ? 'asking'
                          : needsAttentionOutcome(outcome)
                            ? 'needs-attention'
                            : 'idle';
                    expect(state, `running=${running} asking=${asking} outcome=${outcome}`).toBe(want);
                }
            }
        }
    });

    it('在跑时哪怕上一轮是错的，也不标 needs-attention（它自己会接着干）', async () => {
        expect(botPhaseOf({ running: true, asking: false, outcome: 'failed' })).toBe('running');
        expect(botPhaseOf({ running: true, asking: true, outcome: 'failed' })).toBe('running');
    });

    it('用户按停之后回到 idle，而不是一直红着', async () => {
        expect(botPhaseOf({ running: false, asking: false, outcome: 'interrupted' })).toBe('idle');
    });

    it('从没跑过的席位是 idle（不是 needs-attention）', async () => {
        expect(botPhaseOf({ running: false, asking: false, outcome: undefined })).toBe('idle');
    });
});

describe('失联（stalled）必须是出错状态，不是正常', () => {
    it('stalled 归 failure 类，占「要你看」名额', async () => {
        expect(outcomeClassOf('stalled')).toBe('failure');
        expect(needsAttentionOutcome('stalled')).toBe(true);
        expect(botPhaseOf({ running: false, asking: false, outcome: 'stalled' })).toBe('needs-attention');
    });

    it('人按的停不占名额（事实，不是故障）', async () => {
        expect(needsAttentionOutcome('interrupted')).toBe(false);
        expect(botPhaseOf({ running: false, asking: false, outcome: 'interrupted' })).toBe('idle');
    });
});
