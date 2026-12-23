// rawYaml.test.ts —— 原始请求体排成 YAML（u49，用户 2026-12-10）。
//
// 判据：
//   Y1 键序 = 原 JSON 的键序（与「原文（JSON）」视图逐键一致），值的类型不被改写成字符串
//   Y2 多行 content 按行落下、**缩进成子节点**（不是一整行转义串）—— 「内部 yaml 接成子节点」
//   Y3 内部 YAML 的层级原样保留（`help:` / `about:` 仍能顺着读）
//   Y4 数组 of objects 用 `- role: …` 形状，后续键与之对齐
//   Y5 解不出 JSON 时**原样返回**（不吞证据、不抛）
//   Y6 公共缩进去掉一层（原件里本来就带缩进的 YAML 不会越缩越深）

import { describe, expect, it } from 'vitest';

import { yamlMaxDepth, yamlOfRawBody, yamlOfValue } from '../src/lib/raw-yaml';

// 2026-12-23 用户（wire 改紧凑 JSON 后）：YAML 视图里 `system` 等字段内部的 JSON 也要 YAML 化
// （否则 60KB 的 system 又变成一整行转义串，没法读）。
describe('Y8 字段内嵌的 JSON 串也会排成 YAML 子节点', () => {
    it('顶层 system 字符串（紧凑 JSON）→ 嵌套 YAML 树', () => {
        const system = JSON.stringify({
            conventions: '标题在前',
            help: { about: '多行\n第二行' },
            vars: { docs: { 'a.md': { size: 10 } } },
        });
        const text = yamlOfRawBody(
            JSON.stringify({ model: 'm', system, messages: [{ role: 'user', content: 'hi' }] }),
        );
        expect(text.split('\n').slice(0, 9)).toEqual([
            'model: m',
            'system:',
            '  conventions: 标题在前',
            '  help:',
            '    about:',
            '      多行',
            '      第二行',
            '  vars:',
            '    docs:',
        ]);
        expect(text).not.toContain('\\"conventions\\"');
    });

    it('messages[].content 里的 JSON 信封（notify / chat）也展开；非 JSON 文本原样', () => {
        const notify = JSON.stringify({ notify: [{ kind: 'compact', summary: '折叠了' }] });
        const text = yamlOfRawBody(
            JSON.stringify({
                messages: [
                    { role: 'user', content: notify },
                    { role: 'user', content: '纯文本' },
                    { role: 'tool', content: JSON.stringify([{ ok: true, n: 2 }]) },
                ],
            }),
        );
        expect(text.split('\n')).toEqual([
            'messages:',
            '  - role: user',
            '    content:',
            '      notify:',
            '        - kind: compact',
            '          summary: 折叠了',
            '  - role: user',
            '    content: 纯文本',
            '  - role: tool',
            '    content:',
            '      - ok: true',
            '        n: 2',
        ]);
    });

    it('内嵌空对象 / 空数组写成 {} / []（不留悬空键）', () => {
        expect(yamlOfRawBody(JSON.stringify({ system: '{}' }))).toBe('system: {}');
        expect(
            yamlOfRawBody(JSON.stringify({ messages: [{ role: 'user', content: '[]' }] })).split('\n'),
        ).toEqual(['messages:', '  - role: user', '    content: []']);
    });

    it('看起来像 JSON 但解不出来（截断）→ 退回原字符串，不抛', () => {
        const text = yamlOfRawBody(JSON.stringify({ system: '{"a": 1' }));
        expect(text).toContain('system:');
        expect(text).toContain('\\"a\\"');
    });
});

const SYSTEM = '你是「diy」，这个实体的专属 bot。\nhelp:\n  about: |-\n    YAML 信封\n  vars:\n    - a\n    - b';

describe('Y1/Y4 顶层与数组', () => {
    it('键序保持原 JSON 顺序（tools / messages / max_tokens / model），数字保持数字', () => {
        const body = JSON.stringify({
            tools: [{ name: 'bash' }],
            messages: [{ role: 'user', content: '你好' }],
            max_tokens: 1000,
            model: 'deepseek-v4.1-flash',
        });
        expect(yamlOfRawBody(body).split('\n')).toEqual([
            'tools:',
            '  - name: bash',
            'messages:',
            '  - role: user',
            '    content: 你好',
            'max_tokens: 1000',
            'model: deepseek-v4.1-flash',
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

// 概览页签（属性表）走的是 `yamlOfValue`：用户 2026-12-11「需要格式化为 yaml 形式多行显示，
// 现在是单行；还需要把内部 yaml 字符也接续为整个 yaml 子节点」。
describe('Y6 yamlOfValue —— 属性表也排成 YAML，内层 YAML 接成子节点', () => {
    it('多行字符串按行落下，成为一个子节点块（不再是一行转义串）', () => {
        const text = yamlOfValue({
            'gen_ai.system_instructions': 'help:\n  about: |-\n    你是 diy',
            'gen_ai.request.model': 'deepseek-v4.1-flash',
        });
        const lines = text.split('\n');
        expect(lines[0]).toBe('gen_ai.system_instructions:');
        expect(lines[1]).toBe('  help:');
        expect(lines[2]).toBe('    about: |-');
        expect(lines[3]).toBe('      你是 diy');
        expect(lines[4]).toBe('gen_ai.request.model: deepseek-v4.1-flash');
        expect(text).not.toContain('\\n');
    });

    it('数字 / 布尔 / null 按标量写，嵌套对象逐层缩进', () => {
        const text = yamlOfValue({
            'diy2.llm.ttfb_ms': 2270,
            'diy2.attrs.truncated': false,
            nested: { a: 1, list: [1, 2] },
            empty: null,
        });
        expect(text.split('\n')).toEqual([
            'diy2.llm.ttfb_ms: 2270',
            'diy2.attrs.truncated: false',
            'nested:',
            '  a: 1',
            '  list:',
            '    - 1',
            '    - 2',
            'empty: null',
        ]);
    });
});

describe('Y7 按层次折叠（编辑器循环展开按钮）', () => {
    const body = yamlOfRawBody(
        JSON.stringify({
            model: 'm',
            system: 'tools:\n  files: x\n  ask: y',
            messages: [{ role: 'user', content: 'hi' }],
        }),
    );

    it('最大层次按每 2 空格一层算', () => {
        // messages → `  - role: user`（1）→ `    content: hi`（2）；system → tools（1）→ files（2）
        expect(yamlMaxDepth(body)).toBe(2);
    });

    it('层次折叠不再删行：由显示组件的默认折叠集实现（见 codeLines.test）', () => {
        // 旧的「按深度过滤掉行」已取消 —— 折叠只藏子孙、可逐行点开；这里只钉最大层次口径
        expect(yamlMaxDepth('a: 1')).toBe(0);
    });
});
