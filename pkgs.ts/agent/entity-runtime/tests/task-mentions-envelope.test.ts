// task-mentions-envelope.test.ts —— 结构化任务提及进模型 user 信封（2026-12-20 u35）。
//
// 钉两件事：chat 项带 mentions（kind/number/id/title/status），没有就不带这个键；
// 从 room item 派生公共日志 → 信封也把 mentions 带过去（模型直接读结构，不用猜 `@1`）。

import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';

import { promptOf } from '@diy-agent/agent';
import { entriesFromItems, envelopePartsOf } from '@diy-agent/agent/timeline-log';
import type { ChatTaskMentionRef, Item } from '@diy-agent/protocol';

const HUMAN = { id: 'human:我', name: '我', color: '#999', role: 'human' as const };
const MENTION: ChatTaskMentionRef = {
    kind: 'task',
    number: 1,
    id: 'task:t-001',
    title: '任务树与多会话',
    status: 'open',
};

describe('任务提及进 user 信封（u35）', () => {
    it('promptOf：chat 项带结构化 mentions（合法 YAML）', async () => {
        const parsed = load(promptOf({ text: '@1 发消息给他问他在干啥', author: HUMAN, mentions: [MENTION] })) as {
            chat: Array<{ from: string; text: string; mentions?: unknown }>;
        };
        expect(parsed.chat[0]).toEqual({
            from: 'human:我',
            text: '@1 发消息给他问他在干啥',
            mentions: [
                { kind: 'task', number: 1, id: 'task:t-001', title: '任务树与多会话', status: 'open' },
            ],
        });
    });

    it('promptOf：没有 mentions 不带那个键（老形状不变）', async () => {
        const text = promptOf({ text: '你好', author: HUMAN });
        expect(text).not.toContain('mentions');
        expect(load(text)).toEqual({ chat: [{ from: 'human:我', text: '你好' }] });
    });

    it('item.data.mentions → 公共日志条目 → 信封 chat 项', async () => {
        const item = {
            type: 'chat',
            id: 'u-1',
            seq: 1,
            order: 1,
            at: 1000,
            status: 'done',
            turn: 1,
            turnId: 'turn-1',
            author: HUMAN,
            data: { text: '@1 看下', mentions: [MENTION] },
            scope: 'public',
            target: { how: 'mention', recipients: ['bot:1'] },
        } as unknown as Item;
        const entries = entriesFromItems([item]);
        expect(entries[0]?.kind).toBe('say');
        if (entries[0]?.kind !== 'say') throw new Error('不是 say');
        expect(entries[0].mentions).toEqual([MENTION]);
        const parts = envelopePartsOf(entries[0], 'bot:1');
        expect(parts?.chat?.[0]?.mentions).toEqual([MENTION]);
    });
});
