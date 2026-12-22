import { describe, expect, it } from 'vitest';

import { humanizeTimestamps, toYamlDisplay } from '../src/lib/yaml';

// 2026-12-11 用户第二次提「嵌套 JSON 很难阅读」，贴的是 `requirement_get` 的输出：
// `todos` 显示成 `"[{\"id\":\"c1\"…}]"` 一坨转义串。源码视图早就是 YAML 了，工具结果这块还停在 JSON。
describe('工具输出用 YAML 展示（不是 JSON）', () => {
    it('requirement 行的 todos / review_notes 解开成列表，不再是转义串', () => {
        const row: Record<string, unknown> = {
            id: 'u23',
            status: 'open',
            requirement: '卡片视觉分层',
            todos: '[{"id":"c1","text":"一","done":true}]',
            review_notes: '[]',
            created_at: 1796804238114,
        };
        const text = toYamlDisplay(row);
        expect(text).toContain('todos:');
        expect(text).toContain('- id: c1');
        expect(text).toContain('review_notes: []');
        // 转义串 / 花括号堆砌这两个特征不该出现
        expect(text).not.toContain('"[{');
        expect(text).not.toContain('{\n  "id"');
        // 时间戳成本地可读时间（源码视图同一套规矩；2026-12-21 用户：不要裸数字/ISO 串）
        expect(text).toMatch(/created_at: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
    });

    it('at / camelCase *At 时间戳同样转成用户时区可读时间（不是 epoch 数字）', () => {
        const text = toYamlDisplay({
            at: 1797824795048,
            createdAt: 1797815691194,
            closedAt: 1797843002039,
            seq: 12,
        });
        expect(text).toMatch(/at: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
        expect(text).toMatch(/createdAt: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
        expect(text).toMatch(/closedAt: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
        expect(text).not.toContain('1797824795048');
        expect(text).toContain('seq: 12');
    });

    it('humanizeTimestamps：嵌套（修改要求 at / 批的 createdAt）都换成可读时间，不改原对象', () => {
        const raw = {
            id: '1',
            createdAt: 1797815691194,
            notes: [{ id: 'n1', text: '还好', at: 1797824795048 }],
        };
        const out = humanizeTimestamps(raw) as Record<string, unknown>;
        expect(out['createdAt']).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
        const notes = out['notes'] as Array<Record<string, unknown>>;
        expect(notes[0]?.['at']).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
        // 原对象没被改（展示转换）
        expect(raw.createdAt).toBe(1797815691194);
    });

    it('嵌套对象里的 JSON 列同样解开', () => {
        const text = toYamlDisplay({ requirement: { id: 'u1', todos: '[{"id":"c1","text":"一","done":false}]' } });
        expect(text).toContain('- id: c1');
        expect(text).not.toContain('"[{');
    });
});
