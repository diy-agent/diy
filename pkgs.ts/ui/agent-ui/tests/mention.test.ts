// mention.test.ts —— @ 提及纯逻辑（批 18 / u58：从 chat-core mention.ts 抽到 agent-ui）。

import { describe, expect, it } from 'vitest';

import {
    completeMention,
    filterMentionCandidates,
    mentionNamesOf,
    mentionQuery,
    moveActive,
    type AgentMentionCandidate,
} from '@diy-agent/agent-ui';

const CANDIDATES: AgentMentionCandidate[] = [
    { id: 'bot-a', name: 'Alice', color: '#f00', isOwner: true },
    { id: 'bot-b', name: 'bob', color: '#0f0' },
];

describe('mention 纯逻辑（agent-ui）', () => {
    it('mentionQuery：行首或空白后的 @ 才触发', () => {
        expect(mentionQuery('@')).toBe('');
        expect(mentionQuery(' @ali')).toBe('ali');
        expect(mentionQuery('hello @bob')).toBe('bob');
        expect(mentionQuery('hello@bob')).toBeNull();
        expect(mentionQuery('hello @bob ')).toBeNull();
        expect(mentionQuery('没有 at')).toBeNull();
    });

    it('filterMentionCandidates：名字子串、不区分大小写；空查询返回全部', () => {
        expect(filterMentionCandidates(CANDIDATES, '')).toEqual(CANDIDATES);
        expect(filterMentionCandidates(CANDIDATES, 'ali').map((c) => c.name)).toEqual(['Alice']);
        expect(filterMentionCandidates(CANDIDATES, 'BO').map((c) => c.name)).toEqual(['bob']);
        expect(filterMentionCandidates(CANDIDATES, 'zzz')).toEqual([]);
    });

    it('completeMention：把末尾 @query 替换成 @name + 空格', () => {
        expect(completeMention('hello @bo', 'bob')).toBe('hello @bob ');
        expect(completeMention('@', 'Alice')).toBe('@Alice ');
    });

    it('moveActive：↑↓ 循环', () => {
        expect(moveActive(0, 1, 2)).toBe(1);
        expect(moveActive(1, 1, 2)).toBe(0);
        expect(moveActive(0, -1, 2)).toBe(1);
        expect(moveActive(0, 1, 0)).toBe(0);
    });

    it('mentionNamesOf：只认候选里的名字，按出现顺序去重', () => {
        expect(mentionNamesOf('@bob 看下 @Alice 和 @unknown 再 @bob', CANDIDATES)).toEqual(['bob', 'Alice']);
        expect(mentionNamesOf('邮箱 a@bob.com', CANDIDATES)).toEqual([]);
    });
});
