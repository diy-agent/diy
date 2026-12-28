// mention.test.ts —— @ 提及规则的唯一真源（两个表面共用）。

import { describe, expect, it } from 'vitest';

import {
    completeMention,
    dismissMention,
    filterMentionCandidates,
    mentionCandidatesOf,
    mentionLabelOf,
    mentionQuery,
    moveActive,
    refQuery,
} from '../src/mention';
import type { MentionCandidate } from '../src/mention';
import type { Bot } from '../src/types';

const bots: Record<string, Bot> = {
    a: { id: 'a', name: 'diy', color: '#111', persona: '', homeChatId: 'p', modelKey: 'm' },
    b: { id: 'b', name: '小满', color: '#222', persona: '', homeChatId: 'p', modelKey: 'm' },
};

describe('mentionQuery', () => {
    it('行首或空白后的 @ 才算提及', () => {
        expect(mentionQuery('@')).toBe('');
        expect(mentionQuery('@di')).toBe('di');
        expect(mentionQuery('你好 @小')).toBe('小');
        expect(mentionQuery('a@b')).toBeNull();
        expect(mentionQuery('@diy 说')).toBeNull();
    });
});

describe('filterMentionCandidates', () => {
    const candidates = mentionCandidatesOf(['a', 'b'], bots);

    it('空查询返回全部，按实体顺序（第一个是 owner），末尾跟一个 @all 虚拟项', () => {
        // `all` 是虚拟选项（2026-12-05）：不是成员，路由层单独认（`@all` → 全员），
        // 所以它排在最后、isOwner 一定为 false —— 它不可能「属于」谁。
        expect(filterMentionCandidates(candidates, '').map((c) => c.name)).toEqual(['diy', '小满', 'all']);
        expect(candidates[0]?.isOwner).toBe(true);
        expect(candidates[1]?.isOwner).toBe(false);
        expect(candidates.find((c) => c.name === 'all')?.isOwner).toBe(false);
    });

    it('按名字子串过滤，大小写无关', () => {
        expect(filterMentionCandidates(candidates, 'DI').map((c) => c.id)).toEqual(['a']);
        expect(filterMentionCandidates(candidates, '满').map((c) => c.id)).toEqual(['b']);
        expect(filterMentionCandidates(candidates, 'zzz')).toEqual([]);
    });
});

describe('filterMentionCandidates：任务候选（2026-12-20）', () => {
    const tasks: MentionCandidate[] = [
        {
            id: 'task-23',
            name: '23',
            isOwner: false,
            kind: 'task',
            number: 23,
            title: 'chat UI 重构',
            status: 'open',
        },
        {
            id: 'task-7',
            name: '7',
            isOwner: false,
            kind: 'task',
            number: 7,
            title: '修复 mermaid 渲染',
            status: 'closed',
        },
    ];

    it('空查询返回全部任务', () => {
        expect(filterMentionCandidates(tasks, '').map((c) => c.id)).toEqual(['task-23', 'task-7']);
    });

    it('按任务号搜（支持 `@23` / `#23` 写法，也匹配子串）', () => {
        expect(filterMentionCandidates(tasks, '23').map((c) => c.id)).toEqual(['task-23']);
        expect(filterMentionCandidates(tasks, '@23').map((c) => c.id)).toEqual(['task-23']);
        expect(filterMentionCandidates(tasks, '#23').map((c) => c.id)).toEqual(['task-23']);
        expect(filterMentionCandidates(tasks, '@').map((c) => c.id)).toEqual(['task-23', 'task-7']);
    });

    it('按任务名搜（大小写无关），保持原顺序', () => {
        expect(filterMentionCandidates(tasks, 'CHAT ui').map((c) => c.id)).toEqual(['task-23']);
        expect(filterMentionCandidates(tasks, 'MERMAID').map((c) => c.id)).toEqual(['task-7']);
        expect(filterMentionCandidates(tasks, '修复').map((c) => c.id)).toEqual(['task-7']);
    });
});

describe('补全', () => {
    it('把末尾 @query 换成 @name + 空格', () => {
        expect(completeMention('你好 @小', '小满')).toBe('你好 @小满 ');
        expect(completeMention('@', 'diy')).toBe('@diy ');
    });

    it('Esc 取消时删掉 @query', () => {
        expect(dismissMention('你好 @小')).toBe('你好 ');
        expect(dismissMention('@')).toBe('');
    });

    it('↑↓ 在候选间循环', () => {
        expect(moveActive(0, 1, 2)).toBe(1);
        expect(moveActive(1, 1, 2)).toBe(0);
        expect(moveActive(0, -1, 2)).toBe(1);
        expect(moveActive(3, 1, 0)).toBe(0);
    });
});

describe('2026-12-22 批 31 修改要求：字母前缀搜索 + 面包屑', () => {
    const refs: MentionCandidate[] = [
        { id: 'u89', name: '89', isOwner: false, kind: 'workitem', number: 89, title: '统一引用形式', parent: '31' },
        { id: 'u9', name: '9', isOwner: false, kind: 'workitem', number: 9, title: 'skill 列表', parent: '21' },
        { id: '31', name: '31', isOwner: false, kind: 'batch', number: 31, title: '统一引用' },
        { id: '2', name: '2', isOwner: false, kind: 'batch', number: 2, title: '旧批' },
    ];

    it('filterMentionCandidates：WorkItem按 R / D / u 前缀搜得到，批按 B 前缀搜得到（带不带 # 都行）', () => {
        expect(filterMentionCandidates(refs, 'R89').map((c) => c.id)).toEqual(['u89']);
        expect(filterMentionCandidates(refs, '#W89').map((c) => c.id)).toEqual(['u89']);
        expect(filterMentionCandidates(refs, 'D89').map((c) => c.id)).toEqual(['u89']);
        expect(filterMentionCandidates(refs, '#D89').map((c) => c.id)).toEqual(['u89']);
        expect(filterMentionCandidates(refs, 'u89').map((c) => c.id)).toEqual(['u89']);
        expect(filterMentionCandidates(refs, 'B31').map((c) => c.id)).toEqual(['31']);
        expect(filterMentionCandidates(refs, '#B31').map((c) => c.id)).toEqual(['31']);
        expect(filterMentionCandidates(refs, 'b2').map((c) => c.id)).toEqual(['2']);
    });

    it('mentionLabelOf：任务面包屑 项目-任务，WorkItem面包屑 批-WorkItem，批仍是 #B', () => {
        expect(mentionLabelOf({ kind: 'task', name: '55', number: 55, title: 'skills', parent: 'diy' })).toBe(
            'diy-skills',
        );
        expect(mentionLabelOf({ kind: 'task', name: '55', number: 55, parent: 'diy' })).toBe('diy-@55');
        expect(mentionLabelOf({ kind: 'workitem', name: '89', number: 89, parent: '31' })).toBe('#B31-#W89');
        expect(mentionLabelOf({ kind: 'workitem', name: '89', number: 89 })).toBe('#W89');
        expect(mentionLabelOf({ kind: 'batch', name: '31', number: 31 })).toBe('#B31');
    });
});

describe('u95 统一引用入口：refQuery / mentionLabelOf', () => {
    it('refQuery：行首或空白后的 `#` 查询；URL / 紧贴字母的不算', () => {
        expect(refQuery('#')).toBe('');
        expect(refQuery('看 #W')).toBe('W');
        expect(refQuery('x #B2 后面')).toBeNull();
        expect(refQuery('a#b')).toBeNull();
        expect(refQuery('#W3 ')).toBeNull();
    });

    it('mentionLabelOf：任务 @12、WorkItem #W3、批 #B2', () => {
        expect(mentionLabelOf({ kind: 'task', name: '12', number: 12 })).toBe('@12');
        expect(mentionLabelOf({ kind: 'workitem', name: '3', number: 3 })).toBe('#W3');
        expect(mentionLabelOf({ kind: 'batch', name: '2', number: 2 })).toBe('#B2');
    });
});

describe('u97：同名项目 @ 用目录消歧', () => {
    it('project 带 dir 时 label 为 `@名字（目录）`；不带仍 `@名字`', () => {
        expect(mentionLabelOf({ kind: 'project', name: 'diy', dir: '~/git/diy/diy' })).toBe(
            '@diy（~/git/diy/diy）',
        );
        expect(mentionLabelOf({ kind: 'project', name: 'notes' })).toBe('@notes');
    });

    it('filterMentionCandidates 可按目录片段搜到重名项目', () => {
        const list = [
            { id: 'a', name: 'diy', kind: 'project', isOwner: false, dir: '~/git/diy/diy' },
            { id: 'b', name: 'diy', kind: 'project', isOwner: false, dir: '~/git/diy/diy-v2' },
            { id: 'c', name: 'notes', kind: 'project', isOwner: false },
        ] as const;
        expect(filterMentionCandidates(list.slice(), 'v2').map((c) => c.id)).toEqual(['b']);
        expect(filterMentionCandidates(list.slice(), 'diy').map((c) => c.id)).toEqual(['a', 'b']);
    });
});
