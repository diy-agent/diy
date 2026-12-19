// codeLines.test.ts —— 按 YAML 缩进层级折叠的纯函数。
//
// 判据：
//   C1 缩进按 2 空格一级，制表符算 1 级
//   C2 展开到 level 层 ⇒ 只取深度 ≥ level 的最外层折叠点（嵌套不重复产出）
//   C3 折叠范围到子树最后一个更深缩进行（中间空行不算子行）
//   C4 level ≥ 最大层次 ⇒ 不折叠（空数组）

import { describe, expect, it } from 'vitest';

import { lineDepthOf, topFoldStopsOfLines } from '../src/lib/code-lines';

const YAML = ['help:', '  about: |-', '    一行说明', 'vars:', '  task:', '    body: "空"', '# 注释', ''];

describe('C1 缩进层次', () => {
    it('2 空格一级、制表符一级、空行不影响', () => {
        expect(lineDepthOf('a: 1')).toBe(0);
        expect(lineDepthOf('  b: 2')).toBe(1);
        expect(lineDepthOf('    c: 3')).toBe(2);
        expect(lineDepthOf('\td: 4')).toBe(1);
    });
});

describe('C2/C3 按层级折叠点', () => {
    it('展开到 0 层 ⇒ 顶层可折叠行折起（子树最后一行算对）', () => {
        expect(topFoldStopsOfLines(YAML, 0)).toEqual([
            { index: 0, lastChildIndex: 2 },
            { index: 3, lastChildIndex: 5 },
        ]);
    });

    it('展开到 1 层 ⇒ 顶层不折，折起第二层（只折子行）', () => {
        expect(topFoldStopsOfLines(YAML, 1)).toEqual([
            { index: 1, lastChildIndex: 2 },
            { index: 4, lastChildIndex: 5 },
        ]);
    });

    it('嵌套链条只取最外层折叠点（不产出重叠范围）', () => {
        const nested = ['a:', '  b:', '    c:', '      d:'];
        expect(topFoldStopsOfLines(nested, 0)).toEqual([{ index: 0, lastChildIndex: 3 }]);
        expect(topFoldStopsOfLines(nested, 1)).toEqual([{ index: 1, lastChildIndex: 3 }]);
        expect(topFoldStopsOfLines(nested, 2)).toEqual([{ index: 2, lastChildIndex: 3 }]);
    });

    it('中间夹空行：折叠范围到最后一个有内容的子行，不把后面兄弟算进来', () => {
        const lines = ['a:', '  b: 1', '', '  c: 2', '', 'd: 3'];
        expect(topFoldStopsOfLines(lines, 0)).toEqual([{ index: 0, lastChildIndex: 3 }]);
    });
});

describe('C4 全展开', () => {
    it('level ≥ 最大层次 ⇒ 空（不折任何行）', () => {
        expect(topFoldStopsOfLines(YAML, 2)).toEqual([]);
        expect(topFoldStopsOfLines(YAML, 99)).toEqual([]);
    });
});
