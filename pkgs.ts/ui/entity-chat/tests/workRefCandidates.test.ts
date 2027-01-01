// workRefCandidates.test.ts —— `#` 引用候选 / 标签 / 搜索（Work #312 u4）。
//
// 用户原话：「#312 加活儿，现在 work 编号已经和当前 输入框 chip 富文本输入不符合了，需要更新，
// 比如 #312 #312.1 用来指出 work 或 workitem 编号引用，还可以 #文本 搜索匹配词，注意和 @ / # 形式的统一」。
//
// 钉：
//   · Work 候选 `#312`（kind task、ref 类型 task）+ WorkItem 候选 `#312.1`（kind workitem、workNumber=所属 Work 编号）；
//   · `#312` 搜到 Work #312（以及它的 WorkItem 候选），`#312.1` 精准搜到那条 WorkItem；
//   · `#文本` 按标题 / WorkItem 首行匹配；旧写法 `#W89` / `u89` 仍兼容；
//   · refLabelOf：Work → `#312`，WorkItem → `#312.1`（无 workNumber 退回 `#W1`）。
import { describe, expect, it } from 'vitest';

import { filterMentionCandidates, mentionLabelOf, refLabelOf } from '@diy-agent/chat-core';

import type { Chat } from '../src/model';
import { hashRefCandidatesOf, workItemRefCandidatesOf, workRefCandidatesOf } from '../src/workMentions';

const work = (id: string, number: number, title: string, status: string): Chat =>
    ({ id, type: 'task', number, title, status }) as unknown as Chat;

const works = [
    work('w-312', 312, 'work 卡交互简化', 'open'),
    work('w-100', 100, '已归档的活', 'closed'),
];
const boards = {
    'w-312': {
        rows: [
            { id: 'u1', number: 1, workitem: 'work 卡布局：标题下移\n细节', status: 'open' },
            { id: 'u3', number: 3, workitem: '输入框引用', status: 'done' },
        ],
    },
};

describe('# 引用候选（Work #312 u4）', () => {
    it('Work 候选：#312，open 在前、编号倒序；带标题与状态', () => {
        const list = workRefCandidatesOf(works);
        expect(list.map((c) => [c.id, c.number, refLabelOf(c)])).toEqual([
            ['w-312', 312, '#312'],
            ['w-100', 100, '#100'],
        ]);
        expect(list[0]).toMatchObject({ kind: 'task', title: 'work 卡交互简化', status: 'open' });
    });

    it('WorkItem 候选：#312.1 / #312.3，带 workNumber / workTitle / 首行标题', () => {
        const list = workItemRefCandidatesOf(works, boards);
        expect(list.map((c) => refLabelOf(c))).toEqual(['#312.1', '#312.3']);
        expect(list[0]).toMatchObject({
            id: 'w-312::u1',
            kind: 'workitem',
            number: 1,
            workNumber: 312,
            workTitle: 'work 卡交互简化',
            title: 'work 卡布局：标题下移',
            status: 'open',
        });
    });

    it('hashRefCandidatesOf：Work 在前、WorkItem 在后', () => {
        const all = hashRefCandidatesOf(works, boards);
        expect(all.map((c) => refLabelOf(c)).slice(0, 2)).toEqual(['#312', '#100']);
        expect(all.map((c) => c.id)).toEqual(['w-312', 'w-100', 'w-312::u1', 'w-312::u3']);
    });

    it('搜索：#312 搜到 Work；#312.1 精准搜到 WorkItem；#文本 搜标题', () => {
        const all = hashRefCandidatesOf(works, boards);
        expect(filterMentionCandidates(all, '#312').map((c) => c.id)).toContain('w-312');
        expect(filterMentionCandidates(all, '#312.1').map((c) => c.id)).toEqual(['w-312::u1']);
        expect(filterMentionCandidates(all, '#输入框').map((c) => c.id)).toEqual(['w-312::u3']);
        expect(filterMentionCandidates(all, '卡布局').map((c) => c.id)).toEqual(['w-312::u1']);
    });

    it('旧写法兼容：#W1 / u1 仍能搜到 WorkItem', () => {
        const all = hashRefCandidatesOf(works, boards);
        expect(filterMentionCandidates(all, '#W1').map((c) => c.id)).toEqual(['w-312::u1']);
        expect(filterMentionCandidates(all, 'u3').map((c) => c.id)).toEqual(['w-312::u3']);
    });

    it('refLabelOf / mentionLabelOf：WorkItem 带 workNumber 用 #312.1；不带退回旧 #W', () => {
        expect(refLabelOf({ kind: 'workitem', name: '1', number: 1, workNumber: 312 })).toBe('#312.1');
        expect(refLabelOf({ kind: 'workitem', name: '3', number: 3 })).toBe('#W3');
        expect(refLabelOf({ kind: 'task', name: '312', number: 312 })).toBe('#312');
        // 既有 @ 的 mentionLabelOf 口径不变（任务仍是 @）
        expect(mentionLabelOf({ kind: 'task', name: '12', number: 12 })).toBe('@12');
        expect(mentionLabelOf({ kind: 'workitem', name: '3', number: 3 })).toBe('#W3');
    });
});
