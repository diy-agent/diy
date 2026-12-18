// codeLines.test.ts —— 行模型（u44）：原文不动，只加「层级 / 可折叠 / 键还是值」。
//
// 判据：
//   C1 缩进按 2 空格一级，文本**逐字保留**（去掉行首空白之外一个字都不改）
//   C2 键行认得出（`help:` / `- key:` / 「带引号的键」），注释与空行分开
//   C3 折叠：折掉一行，它下面更深的子行全藏起来，回到同级就停
//   C4 折起来时说得清藏了几行（不然人不知道漏了什么）

import { describe, expect, it } from 'vitest';

import {
    codeLinesOf,
    defaultCollapsedOfLines,
    hiddenCountOf,
    lineFoldViewOf,
    visibleLines,
} from '../src/lib/code-lines';

const YAML = ['help:', '  about: |-', '    一行说明', 'vars:', '  task:', '    body: "空"', '# 注释', ''].join('\n');

describe('C1/C2 行模型', () => {
    it('缩进按 2 空格一级，文本逐字保留（含前导空白）', () => {
        const lines = codeLinesOf(YAML);
        expect(lines.map((line) => line.depth)).toEqual([0, 1, 2, 0, 1, 2, 0, 0]);
        // text 是**原行**（含前导空白）：缩进是真字符，复制才带得走
        expect(lines[2]!.text).toBe('    一行说明');
        expect(lines[5]!.text).toBe('    body: "空"');
        // 行号从 1 起、连续
        expect(lines.map((line) => line.no)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    it('键 / 注释 / 空行分开', () => {
        const lines = codeLinesOf(YAML);
        expect(lines[0]!.kind).toBe('key');
        expect(lines[1]!.kind).toBe('key');
        expect(lines[2]!.kind).toBe('prose');
        expect(lines[6]!.kind).toBe('comment');
        expect(lines[7]!.kind).toBe('blank');
    });

    it('`- key:` 与带引号的键也认得出', () => {
        const lines = codeLinesOf(['- name: a', '- "带引号": b'].join('\n'));
        expect(lines.map((line) => line.kind)).toEqual(['key', 'key']);
    });

    it('markdown 正文不会被当成键（system 前半段是 markdown）', () => {
        const lines = codeLinesOf(['# 标题', '普通一句话', '- 列表项'].join('\n'));
        expect(lines[0]!.kind).toBe('comment');
        expect(lines[1]!.kind).toBe('prose');
        expect(lines[2]!.kind).toBe('value');
    });
});

describe('C3/C4 折叠', () => {
    it('折掉父行 → 子行全藏起来，同级及以下恢复显示', () => {
        const lines = codeLinesOf(YAML);
        const visible = visibleLines(lines, new Set([1]));
        expect(visible.map((line) => line.no)).toEqual([1, 4, 5, 6, 7, 8]);
    });

    it('折起来时说得清藏了几行', () => {
        const lines = codeLinesOf(YAML);
        // `help:` 下面有 about: 与它的值，共 2 行；空行不算
        expect(hiddenCountOf(lines, lines[0]!)).toBe(2);
        expect(hiddenCountOf(lines, lines[3]!)).toBe(2);
    });
});

describe('C5 层次折叠不删行（并排 diff 的行数组版）', () => {
    const lines = ['help:', '  about: |-', '    一行说明', 'vars:', '  task:', '    body: "空"'];

    it('展开到 1 层 ⇒ 只折起深度 ≥ 1 的可折叠行，顶层不折', () => {
        const collapsed = defaultCollapsedOfLines(lines, 1);
        expect([...collapsed].sort((a, b) => a - b)).toEqual([1, 4]);
    });

    it('折起来只藏子孙，行还在（可再单独展开）；藏的行数算得对', () => {
        const collapsed = defaultCollapsedOfLines(lines, 1);
        const view = lineFoldViewOf(lines, collapsed);
        expect(view.hidden).toEqual([false, false, true, false, false, true]);
        expect(view.hiddenCount[1]).toBe(1);
        // 单独把 `about:` 展开（从折叠集拿掉）：只开这一棵子树，`task:` 仍折着
        const opened = new Set([...collapsed].filter((index) => index !== 1));
        const view2 = lineFoldViewOf(lines, opened);
        expect(view2.hidden).toEqual([false, false, false, false, false, true]);
    });

    it('层级 >= 最大层次 ⇒ 不默认折叠（全展开）', () => {
        expect(defaultCollapsedOfLines(lines, 2).size).toBe(0);
    });
});
