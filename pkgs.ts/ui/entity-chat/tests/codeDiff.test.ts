// codeDiff.test.ts —— 行级 diff（u46）：真的在比文本，而不是「给个 80 字预览」。
//
// 判据（对应 u46）：
//   D1 只改一行 ⇒ 一行 `-` + 一行 `+`，其余是上下文
//   D2 没有变化 ⇒ 折完是空的（界面据此说「逐行相同」，不摊一大堆原文）
//   D3 改动相隔很远 ⇒ 中间的空隙折成 gap，且 gap 覆盖的行数算得对
//   D4 展开某个 gap ⇒ 那些行回来，别的行不动
//   D5 行号两侧各自连续（旧侧不数 `+` 行、新侧不数 `-` 行）

import { describe, expect, it } from 'vitest';

import { diffRowsOf, expandGap, foldDiff, lineDiff, numberDiff } from '../src/lib/code-diff';

const OLD = ['a: 1', 'b: 2', 'c: 3'].join('\n');
const NEW = ['a: 1', 'b: 20', 'c: 3'].join('\n');

describe('D1/D5 行 diff 与行号', () => {
    it('改一行 ⇒ 一行 - / 一行 +，其余不变', () => {
        const diff = lineDiff(OLD, NEW);
        expect(diff.map((line) => line.t).join('')).toBe(' -+ ');
        expect(diff.filter((line) => line.t === '+').map((line) => line.s)).toEqual(['b: 20']);
    });

    it('两侧行号各数各的', () => {
        const numbered = numberDiff(lineDiff(OLD, NEW));
        expect(numbered.map((line) => [line.oldNo, line.newNo])).toEqual([
            [1, 1],
            [2, null],
            [null, 2],
            [3, 3],
        ]);
    });
});

describe('D2/D3/D4 折成改动块', () => {
    it('没有变化 ⇒ 空（界面说「逐行相同」）', () => {
        expect(foldDiff(lineDiff(OLD, OLD))).toEqual([]);
        expect(diffRowsOf('同一个文本', '同一个文本')).toEqual([]);
    });

    it('相隔很远的改动 ⇒ 中间折成 gap，行数算得对', () => {
        const before = Array.from({ length: 30 }, (_, i) => `line ${String(i)}`).join('\n');
        const after = before
            .split('\n')
            .map((line, i) => (i === 2 || i === 27 ? `${line} changed` : line))
            .join('\n');
        const rows = diffRowsOf(before, after, { context: 1 });
        const gaps = rows.filter((row) => row.kind === 'gap');
        expect(gaps.length).toBeGreaterThan(0);
        // 两处改动之间的未变行被折起来了，且总数对得上
        const hidden = gaps.reduce((sum, row) => (row.kind === 'gap' ? sum + row.count : sum), 0);
        expect(hidden).toBeGreaterThan(20);
    });

    it('展开 gap ⇒ 那些行回来，别的行不动', () => {
        const before = Array.from({ length: 20 }, (_, i) => `l${String(i)}`).join('\n');
        const after = before
            .split('\n')
            .map((line, i) => (i === 1 || i === 18 ? `${line}!` : line))
            .join('\n');
        const diff = lineDiff(before, after);
        const rows = foldDiff(diff, { context: 1 });
        const gap = rows.find((row) => row.kind === 'gap');
        expect(gap).toBeDefined();
        const expanded = expandGap(rows, diff, gap!.kind === 'gap' ? gap!.id : '');
        expect(expanded.length).toBeGreaterThan(rows.length);
        expect(expanded.filter((row) => row.kind === 'gap')).toHaveLength(
            rows.filter((row) => row.kind === 'gap').length - 1,
        );
    });
});

describe('D6 大文本不再卡死（3 万行 / 3.8GB DP 的教训，2026-12-17）', () => {
    it('3 万行只差尾部：先剥前缀 → 不走 O(n×m)，结果仍对', () => {
        const base = Array.from({ length: 30_000 }, (_, i) => `line ${String(i)}`);
        const before = base.join('\n');
        const after = [...base, 'added 1', 'added 2'].join('\n');
        const t0 = performance.now();
        const diff = lineDiff(before, after);
        const took = performance.now() - t0;
        expect(diff.filter((line) => line.t === ' ')).toHaveLength(30_000);
        expect(diff.filter((line) => line.t === '+').map((line) => line.s)).toEqual(['added 1', 'added 2']);
        expect(diff.some((line) => line.t === '-')).toBe(false);
        // 原来这条路径要 3.8GB 的 Int32Array；现在应该几十毫秒级
        expect(took).toBeLessThan(500);
    });

    it('两份 5000 行完全不同 → 粗 diff（不分配大 DP），不抛不卡', () => {
        const before = Array.from({ length: 5000 }, (_, i) => `old ${String(i)}`).join('\n');
        const after = Array.from({ length: 5000 }, (_, i) => `new ${String(i)}`).join('\n');
        const t0 = performance.now();
        const diff = lineDiff(before, after);
        expect(performance.now() - t0).toBeLessThan(500);
        expect(diff.filter((line) => line.t === '-')).toHaveLength(5000);
        expect(diff.filter((line) => line.t === '+')).toHaveLength(5000);
    });

    it('中间改一行、两头相同 → 前后缀剥完只 diff 中间那一行', () => {
        const base = Array.from({ length: 10_000 }, (_, i) => `line ${String(i)}`);
        const after = [...base];
        after[5000] = 'line 5000 changed';
        const diff = lineDiff(base.join('\n'), after.join('\n'));
        expect(diff.filter((line) => line.t === '-').map((line) => line.s)).toEqual(['line 5000']);
        expect(diff.filter((line) => line.t === '+').map((line) => line.s)).toEqual(['line 5000 changed']);
        expect(diff.filter((line) => line.t === ' ')).toHaveLength(9999);
    });
});
