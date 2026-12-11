// rawYaml.test.ts —— 原始请求体排成 YAML（u49，用户 2026-12-10）。
//
// 判据：
//   Y1 顶层按人关心的顺序（model / messages / tools），值的类型不被改写成字符串
//   Y2 多行 content 按行落下、**缩进成子节点**（不是一整行转义串）—— 「内部 yaml 接成子节点」
//   Y3 内部 YAML 的层级原样保留（`help:` / `about:` 仍能顺着读）
//   Y4 数组 of objects 用 `- role: …` 形状，后续键与之对齐
//   Y5 解不出 JSON 时**原样返回**（不吞证据、不抛）
//   Y6 公共缩进去掉一层（原件里本来就带缩进的 YAML 不会越缩越深）

import { describe, expect, it } from 'vitest';

import { yamlOfRawBody } from '../src/lib/raw-yaml';

const SYSTEM = '你是「diy」，这个实体的专属 bot。\nhelp:\n  about: |-\n    YAML 信封\n  vars:\n    - a\n    - b';

describe('Y1/Y4 顶层与数组', () => {
    it('键按 model / messages / tools 排，数字保持数字', () => {
        const body = JSON.stringify({
            tools: [{ name: 'bash' }],
            messages: [{ role: 'user', content: '你好' }],
            max_tokens: 1000,
            model: 'deepseek-v4.1-flash',
        });
        expect(yamlOfRawBody(body).split('\n')).toEqual([
            'model: deepseek-v4.1-flash',
            'max_tokens: 1000',
            'messages:',
            '  - role: user',
            '    content: 你好',
            'tools:',
            '  - name: bash',
        ]);
    });

    it('需要引号的值用 JSON 转义（读起来无歧义）', () => {
        expect(yamlOfRawBody(JSON.stringify({ model: '1.0' }))).toBe('model: "1.0"');
    });
});

describe('Y2/Y3/Y6 内部 YAML 接成子节点', () => {
    it('system 的 content 按行落下、缩进，内部层级原样', () => {
        const text = yamlOfRawBody(JSON.stringify({ messages: [{ role: 'system', content: SYSTEM }] }));
        const lines = text.split('\n');
        expect(lines[0]).toBe('messages:');
        expect(lines[1]).toBe('  - role: system');
        expect(lines[2]).toBe('    content:');
        expect(lines[3]).toBe('      你是「diy」，这个实体的专属 bot。');
        expect(lines[4]).toBe('      help:');
        expect(lines[5]).toBe('        about: |-');
        expect(lines[6]).toBe('          YAML 信封');
        expect(lines[7]).toBe('        vars:');
        // 不是一整行转义串
        expect(text).not.toContain('\\n');
    });

    it('公共缩进去一层（原件带 2 空格缩进也不会越缩越深）', () => {
        const indented = '  a: 1\n  b: 2';
        const text = yamlOfRawBody(JSON.stringify({ messages: [{ role: 'system', content: indented }] }));
        expect(text.split('\n').slice(2)).toEqual(['    content:', '      a: 1', '      b: 2']);
    });
});

describe('Y5 解不出 JSON', () => {
    it('原样返回，不抛', () => {
        expect(yamlOfRawBody('<html>502</html>')).toBe('<html>502</html>');
    });
});
