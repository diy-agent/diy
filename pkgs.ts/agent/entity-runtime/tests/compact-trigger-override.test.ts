// compact-trigger-override —— 自动压缩的**触发比例**（Work #334 起；旧 triggerTokens 已删）。
//
// 判据：
//   ① 给了小的 ceilingRatio：小会话也真压（默认 0.90，1M 窗口下永远摸不到）；
//   ② 不给：行为与缺省一致（1M 窗口 + 17k 用量 ⇒ 不压）；
//   ③ 保留量由 keepTurns 决定（0 = 真 0 轮）；比例只回答「什么时候压」。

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

function run(extra: { ceilingRatio?: number }) {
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

describe('自动压缩：触发比例（ceilingRatio）', () => {
    it('给了小的 ceilingRatio（0.001 ⇒ 线 1000）⇒ 真压（keepTurns 0 压到头）', async () => {
        const result = run({ ceilingRatio: 0.001 });
        expect(result).not.toBeNull();
        expect(result!.dropped).toBeGreaterThan(0);
        expect(result!.entries.length).toBeLessThan(entries.length);
    });

    it('没给 ceilingRatio ⇒ 缺省 0.90（1M 窗口 + 17k 用量不触发）', async () => {
        expect(run({})).toBeNull();
    });
});
