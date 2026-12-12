// system-chunks.test.ts —— system 分节（u16）：切分、量字节、两种存法的定位。
//
// 这一份是**写侧与读端共用的唯一实现**，所以测它等于测两边：字节加起来必须等于原串
// （「分段之和 = 总大小」是看板对账的唯一判据），切不出来时不许硬造三节空壳。

import { describe, expect, it } from 'vitest';

import { chunksOfSystem, shortHash, splitSystem, systemBodyOfSegment, systemTextOf } from '../server/system-chunks';

const SYSTEM = [
    '你是「探针」，这个实体的专属 bot。',
    'help:',
    '  about: |',
    '    YAML 信封说明',
    '  vars:',
    '    desc: 变量树',
    'vars:',
    '  task:',
    '    title: 任务一',
    '',
].join('\n');

describe('splitSystem', () => {
    it('按顶层 help: / vars: 切三段，缩进的 `  vars:` 不算起点', () => {
        const parts = splitSystem(SYSTEM);
        expect(parts.map((part) => part.label)).toEqual(['preamble', 'help', 'vars']);
        expect(parts[1]?.text).toContain('YAML 信封说明');
        expect(parts[2]?.text).toContain('task:');
    });

    it('不重不漏：三段拼回去就是原串', () => {
        expect(splitSystem(SYSTEM).map((part) => part.text).join('')).toBe(SYSTEM);
    });

    it('切不出来就整段一节，不硬造空壳', () => {
        expect(splitSystem('只有一句话')).toEqual([{ label: 'system', text: '只有一句话' }]);
    });
});

describe('chunksOfSystem', () => {
    it('每节的字节之和 = 正文字节（看板对账的判据）', () => {
        const chunks = chunksOfSystem(SYSTEM);
        expect(chunks.map((chunk) => chunk.label)).toEqual(['preamble', 'help', 'vars']);
        expect(chunks.reduce((sum, chunk) => sum + chunk.bytes, 0)).toBe(Buffer.byteLength(SYSTEM, 'utf8'));
    });

    it('sha 是这一节的短指纹：同文本同 sha，改一个字就变', () => {
        const a = chunksOfSystem(SYSTEM);
        const b = chunksOfSystem(SYSTEM);
        expect(a.map((chunk) => chunk.sha)).toEqual(b.map((chunk) => chunk.sha));
        const changed = chunksOfSystem(SYSTEM.replace('任务一', '任务二'));
        expect(changed[2]?.sha).not.toBe(a[2]?.sha);
        expect(changed[1]?.sha).toBe(a[1]?.sha);
        expect(a[0]?.sha).toBe(shortHash('你是「探针」，这个实体的专属 bot。'));
    });
});

describe('systemTextOf / systemBodyOfSegment：两种存法都认', () => {
    it('顶层 system（纯文本）原样返回', () => {
        expect(systemTextOf(SYSTEM)).toBe(SYSTEM);
    });

    it('OpenAI 形状（整条 message 的 JSON）解一层取 content', () => {
        expect(systemTextOf(JSON.stringify({ role: 'system', content: SYSTEM }))).toBe(SYSTEM);
    });

    it('role 不是 system 的 JSON 不当 system（原样返回，不会把用户消息切出 help/vars）', () => {
        const json = JSON.stringify({ role: 'user', content: 'help:\nvars:\n' });
        expect(systemTextOf(json)).toBe(json);
    });

    it('role=system 段与 message:system 段都给正文；其它段给 null', () => {
        expect(systemBodyOfSegment({ role: 'system', text: SYSTEM })).toBe(SYSTEM);
        expect(systemBodyOfSegment({ role: 'message', label: 'system', text: JSON.stringify({ role: 'system', content: SYSTEM }) })).toBe(SYSTEM);
        expect(systemBodyOfSegment({ role: 'message', label: 'user', text: '{"role":"user","content":"hi"}' })).toBeNull();
        expect(systemBodyOfSegment({ role: 'tools', text: '[]' })).toBeNull();
        expect(systemBodyOfSegment({ role: 'raw', text: 'not json' })).toBeNull();
    });
});
