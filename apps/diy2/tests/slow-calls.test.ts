// slow-calls.test.ts —— 「这一轮最慢的几个调用」（u35）的硬性质。
//
// 判据：
//   S1 按耗时降序；RPC / 工具 / DB / LLM **混在一张表**里排（不分成四张）
//   S2 `diy2.turn` / `diy2.step` 是**纯容器**，不参与排 —— 否则同一段耗时会各算三次、
//      占比加起来超过 100%
//   S3 `diy2.db` 按种类聚合（真机一轮 42 条，逐条列出来没法看）
//   S4 占比的分母是这一轮的总时长；没有 turn span 时退回「最慢那条」，不除以 0
//   S5 输出里带名字、耗时、占比 —— 人不用自己算

import { describe, expect, it } from 'vitest';

import { rankSlowCalls, renderSlow } from '../src/cli/traces';

type Span = Parameters<typeof rankSlowCalls>[0][number];

function span(name: string, ms: number, attrs: Record<string, unknown> = {}): Span {
    return { name, duration_ms: ms, trace_id: 'a'.repeat(32), attrs };
}

describe('S1/S2 降序 + 容器不参与排', () => {
    it('turn / step 被排除，其余按耗时降序', () => {
        const ranked = rankSlowCalls([
            span('diy2.turn', 1000),
            span('diy2.step', 900),
            span('diy2.llm.request', 600),
            span('diy2.tool.bash', 200),
            span('diy2.compact', 50),
        ]);
        // 只剩三条（turn / step 是容器）
        expect(ranked.calls.map((call) => call.label)).toEqual(['模型请求', '工具 bash', '压缩']);
        expect(ranked.calls.map((call) => call.durationMs)).toEqual([600, 200, 50]);
        // 分母是 turn 的 1000ms
        expect(ranked.totalMs).toBe(1000);
        expect(ranked.calls[0]!.share).toBe(60);
    });

    it('占比加起来不超过 100（容器没被重复计）', () => {
        const ranked = rankSlowCalls([
            span('diy2.turn', 100),
            span('diy2.step', 100),
            span('diy2.llm.request', 60),
            span('diy2.tool.bash', 40),
        ]);
        const sum = ranked.calls.reduce((total, call) => total + call.durationMs, 0);
        expect(sum).toBe(100);
    });
});

describe('S3 DB 按种类聚合', () => {
    it('42 条 select 合成一行，耗时相加、标签带次数', () => {
        const many = Array.from({ length: 42 }, () => span('diy2.db', 1, { 'diy2.db.kind': 'select' }));
        const ranked = rankSlowCalls([span('diy2.turn', 100), ...many, span('diy2.db', 5, { 'diy2.db.kind': 'insert' })]);
        const dbCalls = ranked.calls.filter((call) => call.label.startsWith('DB '));
        expect(dbCalls).toHaveLength(2);
        // insert 5ms 比 select 的总和 42ms 小，所以排在后面 —— 但都在
        expect(dbCalls.map((call) => call.durationMs).sort((a, b) => b - a)).toEqual([42, 5]);
        expect(dbCalls.some((call) => call.label === 'DB select ×42')).toBe(true);
    });
});

describe('S4 分母', () => {
    it('没有 turn span 时退回「最慢那条」，不除以 0', () => {
        const ranked = rankSlowCalls([span('diy2.llm.request', 30), span('diy2.tool.bash', 10)]);
        expect(ranked.totalMs).toBe(30);
        expect(ranked.calls[0]!.share).toBe(100);
        expect(ranked.calls[1]!.share).toBeCloseTo(33.3, 1);
    });

    it('空列表不炸', () => {
        expect(rankSlowCalls([])).toEqual({ totalMs: 0, calls: [] });
    });
});

describe('S5 输出', () => {
    it('带名字、耗时、占比；秒与毫秒各有合适的单位', () => {
        const ranked = rankSlowCalls([
            span('diy2.turn', 3000),
            span('diy2.llm.request', 2500),
            span('diy2.tool.bash', 120),
        ]);
        const text = renderSlow(ranked);
        expect(text).toContain('总时长 3.00s');
        expect(text).toMatch(/83\.3%\s+2\.50s\s+模型请求/);
        expect(text).toMatch(/4%\s+120ms\s+工具 bash/);
    });

    it('没 span 时说清是「还没跑过」而不是给一张空表', () => {
        expect(renderSlow({ totalMs: 0, calls: [] })).toContain('没有 span');
    });
});
