// task-mentions.test.ts —— 发送时的提及解析（2026-12-20 u35 任务号 → u41 富文本记号）。
//
// 锁：富文本记号 `[显示](mention:<type>:<id>)` 按 type+id 查（task / project）；
// 旧 `@<n>` 保留兼容（按任务号查）；只收库里认得的实体；带名称 / 状态快照；同实体去重一次。

import { describe, expect, it } from 'vitest';

import { mentionLinkOf } from '@diy-agent/protocol';

import { parseMentions } from '../server/app';

const TARGETS = {
    works: [
        { id: 'task:t-001', number: 1, title: '任务树与多会话', status: 'open' },
        { id: 'task:t-002', number: 2, title: '任务提及列表与 chip', status: 'closed' },
    ],
    projects: [
        { id: 'proj:diy', name: 'diy' },
        { id: '019b0000-0000-7000-8000-000000000001', name: 'notes' },
    ],
};

describe('parseMentions', () => {
    it('旧 `@1` 仍解析成结构化任务提及（兼容）', () => {
        expect(parseMentions('@1 发消息给他问他在干啥', TARGETS)).toEqual([
            { kind: 'task', number: 1, id: 'task:t-001', title: '任务树与多会话', status: 'open' },
        ]);
    });

    it('富文本记号按 task / project 的 id 解析（id 含 `:` 会被编码）', () => {
        const text = `${mentionLinkOf('task', 'task:t-002', '@2')} 和 ${mentionLinkOf('project', 'proj:diy', '@diy')} 对比`;
        expect(parseMentions(text, TARGETS)).toEqual([
            { kind: 'task', id: 'task:t-002', number: 2, title: '任务提及列表与 chip', status: 'closed' },
            { kind: 'project', id: 'proj:diy', title: 'diy' },
        ]);
    });

    it('多个提及按出现顺序，同一实体只算一次', () => {
        const link1 = mentionLinkOf('task', 'task:t-002', '@2');
        const link2 = mentionLinkOf('task', 'task:t-001', '@1');
        const parsed = parseMentions(`${link1} 先看，然后 ${link2}，最后 @2 再确认 ${link1}`, TARGETS);
        expect(parsed.map((mention) => mention.id)).toEqual(['task:t-002', 'task:t-001']);
    });

    it('记号里显示文本恰好是 @1 时，不额外按旧 @n 解析成另一个任务（复审修正）', () => {
        const targets = {
            ...TARGETS,
            projects: [{ id: 'proj:num', name: '1' }],
        };
        const link = mentionLinkOf('project', 'proj:num', '@1');
        expect(parseMentions(link, targets)).toEqual([{ kind: 'project', id: 'proj:num', title: '1' }]);
    });

    it('不存在的 id / 号 / 非提及写法一律不进 mentions', () => {
        expect(parseMentions(`${mentionLinkOf('task', 'task:gone', '@9')} @99 foo@1.com x@2`, TARGETS)).toEqual([]);
        expect(parseMentions(`${mentionLinkOf('project', 'proj:gone', '@gone')}`, TARGETS)).toEqual([]);
        expect(parseMentions('普通一句话', TARGETS)).toEqual([]);
    });
});
