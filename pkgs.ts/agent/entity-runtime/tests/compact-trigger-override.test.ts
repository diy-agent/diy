// compact-trigger-override —— 「把自动压缩的触发线调低来验」这条配置的行为（用户 2026-12-10）。
//
// 三个判据，每一个都是实测踩出来的：
//   ① 给了覆盖值：小会话也真压（默认线是「窗口 − max(10%, 16k)」，1M 窗口下永远摸不到）；
//   ② 不给覆盖值：行为与以前一致（1M 窗口 + 十几 k 用量 ⇒ 不压）；
//   ③ 保留量也跟着缩：只改触发线的话，保留量仍是「窗口 × 0.16」—— 十几条的会话
//      会被判「保留区比全文还长」而**无可压**（第一次实现就是这么白配的）。

import { describe, expect, it } from 'vitest';
import { simpleCompactor, type TranscriptEntry } from '@diy-agent/agent';

function entry(turn: number, text: string): TranscriptEntry {
    return {
        message: { role: turn % 2 === 1 ? 'user' : 'assistant', content: text },
        origin: 'public',
        turn,
    } as TranscriptEntry;
}

const entries = [
    entry(1, 'a'.repeat(400)),
    entry(2, 'b'.repeat(400)),
    entry(3, 'c'.repeat(400)),
    entry(4, 'd'.repeat(400)),
];

function run(extra: { triggerTokens?: number }) {
    return simpleCompactor.compact({
        entries,
        budget: { keepTurns: 0 },
        turn: 4,
        turnId: 'turn-x',
        windowTokens: 1_000_000,
        usage: { inputTokens: 17_000, outputTokens: 100 },
        ...extra,
    } as never);
}

describe('自动压缩：触发线覆盖', () => {
    it('给了覆盖值（2000）⇒ 真压，且保留量随全文缩（不会「无可压」）', async () => {
        const result = run({ triggerTokens: 2000 });
        expect(result).not.toBeNull();
        expect(result!.dropped).toBeGreaterThan(0);
        expect(result!.entries.length).toBeLessThan(entries.length);
    });

    it('没给覆盖值 ⇒ 与老口径一致（1M 窗口 + 17k 用量不触发）', async () => {
        expect(run({})).toBeNull();
    });
});
