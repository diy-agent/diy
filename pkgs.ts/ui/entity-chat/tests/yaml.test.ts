// 「源码」那块的可读性契约（2026-12-10 用户：「嵌套 JSON 很难阅读，改成 yaml」）。
import { describe, expect, it } from 'vitest';

import { isoLocal, toYamlText, unitRowToYaml } from '../src/lib/yaml';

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

    it('unit 行：内嵌 JSON 的 todos 解成列表、时间戳成本地时间、字段按人关心的顺序', () => {
        const row: Record<string, unknown> = {
            id: 'u23',
            status: 'open',
            created_at: 1796804238114,
            number: 23,
            requirement: '卡片视觉分层',
            todos: JSON.stringify([{ id: 'c1', text: '把三层区分开', done: true, note: '' }]),
            review_notes: '[]',
        };
        const text = unitRowToYaml(row);
        expect(text.split('\n').slice(0, 3)).toEqual(['number: 23', 'status: open', 'requirement: 卡片视觉分层']);
        expect(text).toContain('- id: c1');
        expect(text).toContain('done: true');
        expect(text).toContain('review_notes: []');
        expect(text).toContain(`created_at: ${isoLocal(1796804238114)}`);
        expect(text).not.toContain('1796804238114'); // 裸毫秒数看不出是哪天
        expect(text).not.toContain('\\"'); // 转义引号 = 没解开
    });

    it('历史脏数据（存的不是合法 JSON）原样给，不抛错', () => {
        expect(unitRowToYaml({ todos: '[{坏掉的' })).toBe('todos: "[{坏掉的"');
    });
});
