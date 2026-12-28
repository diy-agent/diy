// mention-links.test.ts —— 富文本提及记号 `[显示](mention:<type>:<id>)` 的唯一编解码（u41）。

import { describe, expect, it } from 'vitest';

import { mentionLinkOf, mentionLinkTokensOf, stripMentionLinks } from '../src/chat';

describe('mentionLinkOf / mentionLinkTokensOf', () => {
    it('往返：id 带 `:` 会被编码，解析时还原', () => {
        const text = mentionLinkOf('task', 'task:t-001', '@12');
        expect(text).toBe('[@12](mention:task:task%3At-001)');
        expect(mentionLinkTokensOf(text)).toEqual([
            { kind: 'task', id: 'task:t-001', label: '@12', text, index: 0 },
        ]);
    });

    it('项目 UUID / 旧 proj id 都认，多个按出现顺序带下标', () => {
        const a = mentionLinkOf('project', '019b0000-0000-7000-8000-000000000001', '@notes');
        const b = mentionLinkOf('project', 'proj:diy', '@diy');
        const text = `${a} 和 ${b}`;
        expect(mentionLinkTokensOf(text)).toEqual([
            { kind: 'project', id: '019b0000-0000-7000-8000-000000000001', label: '@notes', text: a, index: 0 },
            { kind: 'project', id: 'proj:diy', label: '@diy', text: b, index: a.length + 3 },
        ]);
    });

    it('未知 type / 形状不对的不是提及记号', () => {
        expect(mentionLinkTokensOf('[@x](mention:user:abc)')).toEqual([]);
        expect(mentionLinkTokensOf('[@1](mention:task)')).toEqual([]);
        expect(mentionLinkTokensOf('普通文本 @1')).toEqual([]);
    });

    it('stripMentionLinks 把整段记号删除（显示文本带 @，留着会当点名）', () => {
        const text = `看下 ${mentionLinkOf('project', 'proj:diy', '@diy')} 和 @all`;
        const routing = stripMentionLinks(text);
        expect(routing).not.toContain('@diy');
        expect(routing).toContain('@all');
    });
});
