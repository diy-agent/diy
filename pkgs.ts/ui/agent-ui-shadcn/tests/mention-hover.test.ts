// mention-hover.test.ts —— 输入框 chip 悬停卡片找候选（批 31 修改要求：批 / WorkItem chip 也要有卡片）
import { describe, expect, it } from 'vitest';

import { hoverCandidateOf } from '../src/chat-view/mention-hover';

const task = { id: 'task:55', name: '55', isOwner: false, kind: 'task' as const, number: 55, title: 'skills', parent: 'diy' };
const batch = { id: '31', name: '31', isOwner: false, kind: 'batch' as const, number: 31, title: '统一引用' };

describe('hoverCandidateOf', () => {
    it('在 @ 候选里找任务 / 项目，在 # 候选里找批 / WorkItem', () => {
        expect(hoverCandidateOf([task], [batch], 'task', 'task:55')).toBe(task);
        expect(hoverCandidateOf([task], [batch], 'batch', '31')).toBe(batch);
    });

    it('找不到候选（或属性缺失）→ undefined（不假装认得）', () => {
        expect(hoverCandidateOf([task], [batch], 'batch', '99')).toBeUndefined();
        expect(hoverCandidateOf([task], [batch], undefined, '31')).toBeUndefined();
        expect(hoverCandidateOf([task], [batch], 'task', undefined)).toBeUndefined();
    });
});
