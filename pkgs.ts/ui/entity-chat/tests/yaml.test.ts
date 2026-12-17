// 展示用 YAML 的可读性契约（2026-12-10 用户：「嵌套 JSON 很难阅读，改成 yaml」）——
// 2026-12-13 起条目详情不再有「源码」面板，`requirementRowToYaml` 跟着退役，这里只剩通用渲染。
import { describe, expect, it } from 'vitest';

import { toYamlText } from '../src/lib/yaml';

describe('展示用 YAML', () => {
    it('一行一字段、子结构靠缩进，不再出现整段内嵌 JSON', () => {
        const text = toYamlText({ a: 1, b: { c: 'x' }, d: [{ e: true }, 'plain'] });
        expect(text.split('\n')).toEqual(['a: 1', 'b:', '  c: x', 'd:', '  - e: true', '  - plain']);
        expect(text).not.toContain('{"');
    });

    it('多行文本走块标量、空串写成 ""、看起来像数字的字符串加引号', () => {
        expect(toYamlText({ note: '第一行\n第二行', empty: '', num: '42', word: 'ok' })).toBe(
            ['note: |', '  第一行', '  第二行', 'empty: ""', 'num: "42"', 'word: ok'].join('\n'),
        );
    });
});
