// refs.test.ts —— 统一引用记号（u92）：`[显示快照](ref:<type>:<id>)` 构造 + 识别（含旧写法兼容读）。

import { describe, expect, it } from 'vitest';

import { refLinkOf, refLinkTokensOf, refTokensOf } from '../src/refs';

const pick = (text: string): Array<Record<string, unknown>> =>
    refTokensOf(text).map((token) => ({
        type: token.type,
        ...(token.id === undefined ? {} : { id: token.id }),
        ...(token.number === undefined ? {} : { number: token.number }),
        via: token.via,
        index: token.index,
    }));

describe('refLinkOf / refLinkTokensOf', () => {
    it('往返：id 里的 `:` 编码，标签原样；index 是起始下标', () => {
        const link = refLinkOf('task', 'task:t-001', '#12 修复崩溃');
        expect(link).toBe('[#12 修复崩溃](ref:task:task%3At-001)');
        expect(refLinkTokensOf(link)).toEqual([
            {
                type: 'task',
                id: 'task:t-001',
                label: '#12 修复崩溃',
                text: link,
                index: 0,
                via: 'ref',
            },
        ]);
    });

    it('标签里的 `]` / 换行被清洗；缺省标签用 id', () => {
        expect(refLinkOf('project', 'proj-uuid', 'a]b\nc')).toBe('[a b c](ref:project:proj-uuid)');
        expect(refLinkOf('skill', 'diy-spike')).toBe('[diy-spike](ref:skill:diy-spike)');
    });

    it('未知 type 的 ref 链接不认（当普通链接）', () => {
        expect(refLinkTokensOf('[x](ref:user:1)')).toEqual([]);
        expect(refLinkTokensOf('[x](ref:task)')).toEqual([]);
    });
});

describe('refTokensOf —— 新链接 / 旧链接 / 旧裸文本全认', () => {
    it('新 ref 链接：七类都能识别（gh / path 的 id 不编码也原样）', () => {
        const text = [
            refLinkOf('task', 't-1', '#1 修'),
            refLinkOf('project', 'p-1', 'diy'),
            refLinkOf('global', 'g-1', '助手'),
            refLinkOf('workitem', 'r-1', '#W1 WorkItem'),
            refLinkOf('batch', 'b-1', '#B1 批'),
            refLinkOf('skill', 'diy-spike', '/diy-spike'),
            refLinkOf('gh', '787', 'PR #787'),
            refLinkOf('path', 'docs/testing.md', 'docs/testing.md'),
        ].join(' ');
        const tokens = refTokensOf(text);
        expect(tokens.map((token) => token.type)).toEqual([
            'task',
            'project',
            'global',
            'workitem',
            'batch',
            'skill',
            'gh',
            'path',
        ]);
        expect(tokens.every((token) => token.via === 'ref')).toBe(true);
        expect(tokens[7]?.id).toBe('docs/testing.md');
    });

    it('旧 md 链接：mention:task / mention:project / mention:<n> / workitem:<id>', () => {
        expect(pick(`看 [@12](mention:task:task%3At-001) 和 [@diy](mention:project:proj%3Adiy)`)).toEqual([
            { type: 'task', id: 'task:t-001', via: 'legacy-link', index: 2 },
            { type: 'project', id: 'proj:diy', via: 'legacy-link', index: 37 },
        ]);
        expect(pick('[@1](mention:1)')).toEqual([{ type: 'task', number: 1, via: 'legacy-link', index: 0 }]);
        expect(pick('[WorkItem](workitem:r%3A1)')).toEqual([
            { type: 'workitem', id: 'r:1', via: 'legacy-link', index: 0 },
        ]);
    });

    it('旧裸文本：#W3 / u3 → WorkItem；#B2 → 批；t23 / @1 → 任务；PR #787 / gh#787 / #962 → gh', () => {
        expect(pick('#W3')).toEqual([{ type: 'workitem', number: 3, via: 'legacy-text', index: 0 }]);
        expect(pick('u41')).toEqual([{ type: 'workitem', number: 41, via: 'legacy-text', index: 0 }]);
        // 2026-12-27 改名前的旧写法 #R3 仍认
        expect(pick('#R3')).toEqual([{ type: 'workitem', number: 3, via: 'legacy-text', index: 0 }]);
        expect(pick('#B2')).toEqual([{ type: 'batch', number: 2, via: 'legacy-text', index: 0 }]);
        expect(pick('t23')).toEqual([{ type: 'task', number: 23, via: 'legacy-text', index: 0 }]);
        expect(pick('@1')).toEqual([{ type: 'task', number: 1, via: 'legacy-text', index: 0 }]);
        expect(pick('PR #787')).toEqual([{ type: 'gh', id: '787', via: 'legacy-text', index: 0 }]);
        expect(pick('gh#787')).toEqual([{ type: 'gh', id: '787', via: 'legacy-text', index: 0 }]);
        expect(pick('见 #962 看')).toEqual([{ type: 'gh', id: '962', via: 'legacy-text', index: 2 }]);
    });

    it('技能 /skill:<名> 与路径：裸文本也认', () => {
        expect(pick('/skill:diy-spike')).toEqual([
            { type: 'skill', id: 'diy-spike', via: 'legacy-text', index: 0 },
        ]);
        const tokens = refTokensOf('/skills:diy-ship 和 docs/testing.md');
        expect(tokens.map((token) => [token.type, token.id])).toEqual([
            ['skill', 'diy-ship'],
            ['path', 'docs/testing.md'],
        ]);
        expect(tokens[1]!.index).toBeGreaterThan(tokens[0]!.index);
    });

    it('边界：URL / 邮箱 / ## / 链接标签里的裸文本不误伤', () => {
        expect(refTokensOf('https://github.com/diy-agent/diy/pull/1')).toEqual([]);
        expect(refTokensOf('foo@1bar 和 a@example.com')).toEqual([]);
        expect(refTokensOf('##1 与 /path/x/skill:foo')).toEqual([]);
        // label 里的 `#12` / `@1` 不重复产出 token
        expect(refTokensOf('[#12](mention:task:abc) 和 [@1](mention:task:abc)')).toHaveLength(2);
        expect(refTokensOf('[#12](mention:task:abc)')[0]?.text).toBe('[#12](mention:task:abc)');
    });

    it('多记号按出现顺序 + 下标', () => {
        const text = '看 #W3、t23 和 [diy](ref:project:proj-1) 以及 #B2';
        const tokens = refTokensOf(text);
        expect(
            tokens.map((token) => ({ type: token.type, value: token.number ?? token.id, via: token.via })),
        ).toEqual([
            { type: 'workitem', value: 3, via: 'legacy-text' },
            { type: 'task', value: 23, via: 'legacy-text' },
            { type: 'project', value: 'proj-1', via: 'ref' },
            { type: 'batch', value: 2, via: 'legacy-text' },
        ]);
        for (const [index, token] of tokens.entries()) {
            expect(text.slice(token.index, token.index + token.text.length)).toBe(token.text);
            if (index > 0) expect(token.index).toBeGreaterThan(tokens[index - 1]!.index);
        }
    });
});
