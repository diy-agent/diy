// chat-refs.test.ts —— 统一引用解析（u93）：parseChatRefs。
//
// 锁：新 `[显示](ref:<type>:<id>)` 按 type+id 解析并带快照；旧写法（#R3 / #B2 / t1 / @1 /
// /skill:名 / PR # / 路径）同样解析；认不出的实体不进结果；同一实体去重一次。

import { describe, expect, it } from 'vitest';

import { refLinkOf } from '@diy-agent/protocol';

import { globalsTargetOf, parseChatRefs, type RefTargets } from '../server/app';

const TARGETS: RefTargets = {
    tasks: [{ id: 'task:t-001', number: 1, title: '任务树与多会话', status: 'open' }],
    projects: [{ id: 'proj:diy', name: 'diy' }],
    globals: [{ id: 'global:1', name: '助手' }],
    requirements: [{ id: 'u-1', number: 3, requirement: '统一引用', status: 'open' }],
    batches: [{ id: '2', title: '统一引用批' }],
    skills: [
        {
            name: 'diy-spike',
            desc: '试探性开发',
            path: '/skills/diy-spike/SKILL.md',
            content: '技能正文',
        },
    ],
};

describe('parseChatRefs', () => {
    it('新 ref 链接：按 type+id 解析（task / project / global / requirement / batch / skill）并带快照', () => {
        const text = [
            refLinkOf('task', 'task:t-001', '#1 任务树与多会话'),
            refLinkOf('project', 'proj:diy', 'diy'),
            refLinkOf('global', 'global:1', '助手'),
            refLinkOf('requirement', 'u-1', '#R3 统一引用'),
            refLinkOf('batch', '2', '#B2 统一引用批'),
            refLinkOf('skill', 'diy-spike', '/diy-spike'),
        ].join(' ');
        const refs = parseChatRefs(text, TARGETS);
        expect(refs.map((ref) => `${ref.type}:${ref.id}`)).toEqual([
            'task:task:t-001',
            'project:proj:diy',
            'global:global:1',
            'requirement:u-1',
            'batch:2',
            'skill:diy-spike',
        ]);
        expect(refs[0]).toMatchObject({
            label: '#1 任务树与多会话',
            number: 1,
            title: '任务树与多会话',
            status: 'open',
        });
        expect(refs[1]).toMatchObject({ label: 'diy', title: 'diy' });
        expect(refs[2]).toMatchObject({ label: '助手', title: '助手' });
        expect(refs[3]).toMatchObject({
            label: '#R3 统一引用',
            number: 3,
            requirement: '统一引用',
            status: 'open',
        });
        expect(refs[4]).toMatchObject({ label: '#B2 统一引用批', number: 2, title: '统一引用批' });
        expect(refs[5]).toMatchObject({
            label: '/diy-spike',
            desc: '试探性开发',
            path: '/skills/diy-spike/SKILL.md',
            content: '技能正文',
        });
    });

    it('旧裸文本兼容：#R3 / #B2 / t1 / @1 / /skill:名 / PR # / 路径', () => {
        const refs = parseChatRefs('看 #R3、#B2、t1、@1、/skill:diy-spike、PR #787 和 docs/testing.md', TARGETS);
        expect(refs.map((ref) => `${ref.type}:${ref.id}`)).toEqual([
            'requirement:u-1',
            'batch:2',
            'task:task:t-001',
            'skill:diy-spike',
            'gh:787',
            'path:docs/testing.md',
        ]);
    });

    it('globalsTargetOf：从 bots 行取全局助手（域表里没有它的房间）', () => {
        expect(globalsTargetOf([
            { id: 'bot-global', domainType: 'global' },
            { id: 'bot-task', domainType: 'task' },
        ])).toEqual([{ id: 'bot-global', name: '助手' }]);
    });

    it('认不出的实体不进结果（不假装认得出）；同一实体只留一次', () => {
        expect(parseChatRefs(`${refLinkOf('task', 'task:gone', '#9')} 和 #R99`, TARGETS)).toEqual([]);
        const refs = parseChatRefs(`${refLinkOf('requirement', 'u-1', '#R3')} 再提一下 #R3`, TARGETS);
        expect(refs).toHaveLength(1);
        expect(refs[0]).toMatchObject({ type: 'requirement', id: 'u-1' });
    });
});
