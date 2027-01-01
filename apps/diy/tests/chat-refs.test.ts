// chat-refs.test.ts —— 统一引用解析（u93）：parseChatRefs。
//
// 锁：新 `[显示](ref:<type>:<id>)` 按 type+id 解析并带快照；旧写法（#W3 / #B2 / t1 / @1 /
// /skill:名 / PR # / 路径）同样解析；认不出的实体不进结果；同一实体去重一次。

import { describe, expect, it } from 'vitest';

import { refLinkOf } from '@diy-agent/protocol';

import { globalsTargetOf, parseChatRefs, type RefTargets } from '../server/app';

const TARGETS: RefTargets = {
    works: [{ id: 'task:t-001', number: 1, title: '任务树与多会话', status: 'open' }],
    projects: [{ id: 'proj:diy', name: 'diy' }],
    globals: [{ id: 'global:1', name: '助手' }],
    workItems: [{ id: 'u-1', number: 3, workitem: '统一引用', status: 'open' }],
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
    it('新 ref 链接：按 type+id 解析（task / project / global / workitem / skill）并带快照', () => {
        const text = [
            refLinkOf('task', 'task:t-001', '#1 任务树与多会话'),
            refLinkOf('project', 'proj:diy', 'diy'),
            refLinkOf('global', 'global:1', '助手'),
            refLinkOf('workitem', 'u-1', '#W3 统一引用'),
            refLinkOf('skill', 'diy-spike', '/diy-spike'),
        ].join(' ');
        const refs = parseChatRefs(text, TARGETS);
        expect(refs.map((ref) => `${ref.type}:${ref.id}`)).toEqual([
            'task:task:t-001',
            'project:proj:diy',
            'global:global:1',
            'workitem:u-1',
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
            label: '#W3 统一引用',
            number: 3,
            workitem: '统一引用',
            status: 'open',
        });
        expect(refs[4]).toMatchObject({
            label: '/diy-spike',
            desc: '试探性开发',
            path: '/skills/diy-spike/SKILL.md',
            content: '技能正文',
        });
    });

    it('旧裸文本兼容：#W3 / t1 / @1 / /skill:名 / PR # / 路径（#B 批号已随批退役）', () => {
        const refs = parseChatRefs('看 #W3、#B2、t1、@1、/skill:diy-spike、PR #787 和 docs/testing.md', TARGETS);
        expect(refs.map((ref) => `${ref.type}:${ref.id}`)).toEqual([
            'workitem:u-1',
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

    it('#312 u4：组合 workitem 引用（`<workId>::<itemId>`）按 workId+itemId 解析，快照 id 回组合 id', () => {
        const targets: RefTargets = {
            ...TARGETS,
            workItems: [{ id: 'u1', number: 1, workitem: 'work 卡布局', status: 'open', workId: 'w-312' }],
        };
        const refs = parseChatRefs(refLinkOf('workitem', 'w-312::u1', '#312.1'), targets);
        expect(refs).toHaveLength(1);
        expect(refs[0]).toMatchObject({
            type: 'workitem',
            id: 'w-312::u1',
            label: '#312.1',
            number: 1,
            workitem: 'work 卡布局',
            status: 'open',
        });
        // Work 不对的组合 id 不认（不会把两个 Work 的 u1 搞混）
        expect(parseChatRefs(refLinkOf('workitem', 'w-other::u1', '#999.1'), targets)).toEqual([]);
    });

    it('认不出的实体不进结果（不假装认得出）；同一实体只留一次', () => {
        expect(parseChatRefs(`${refLinkOf('task', 'task:gone', '#9')} 和 #W99`, TARGETS)).toEqual([]);
        const refs = parseChatRefs(`${refLinkOf('workitem', 'u-1', '#W3')} 再提一下 #W3`, TARGETS);
        expect(refs).toHaveLength(1);
        expect(refs[0]).toMatchObject({ type: 'workitem', id: 'u-1' });
    });
});
