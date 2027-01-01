// clip-gap.test.ts —— clipToolResult 的 `gap`（#334 u3）
//
// `truncated: { offset, size, resume }` 的 offset/size 来自这里的 gap：它必须是
// **原 text 的字符口径**，且 `原text.slice(offset, offset + size)` 就是被省略的那段 ——
// 否则 agent 按 offset 去 slice 原文会取错。

import { describe, expect, it } from 'vitest';

import { clipToolResult, type ToolResultPolicy } from '../src/compaction.js';

/** 头 2 行 / 尾 2 行 / 单行 10 字符 / 总量够大（只别让字节兜底先触发） */
const POLICY: ToolResultPolicy = {
    render: 'headtail',
    renderData: { head: 2, tail: 2, maxLineChars: 10, maxKeepBytes: 100_000 },
};

describe('clipToolResult.gap（省略段的字符区间，原 text 口径）', () => {
    it('头尾裁剪：gap 精确指向中间被省掉的那段', () => {
        const lines = Array.from({ length: 10 }, (_, i) => `L${i}`);
        const text = lines.join('\n');
        const r = clipToolResult(text, POLICY);
        expect(r.clipped).toBe(true);
        const gap = r.gap!;
        expect(text.slice(gap.offset, gap.offset + gap.size)).toBe(lines.slice(2, 8).join('\n'));
    });

    it('只截超长行：offset 是第一处截断点，size 是共删的字符数', () => {
        const text = ['a', 'x'.repeat(30), 'b'].join('\n');
        const r = clipToolResult(text, POLICY);
        expect(r.clipped).toBe(true);
        const gap = r.gap!;
        // 'a\n' 2 字符 + 前 10 个 x 保留 ⇒ 第一处截断在 12；省掉的 = 该行剩下 20 个 x
        expect(gap.offset).toBe(12);
        expect(gap.size).toBe(20);
        expect(text.slice(gap.offset, gap.offset + gap.size)).toBe('x'.repeat(20));
    });

    it('没裁 ⇒ 没有 gap', () => {
        const r = clipToolResult('short\nlines', POLICY);
        expect(r.clipped).toBe(false);
        expect(r.gap).toBeUndefined();
    });
});
