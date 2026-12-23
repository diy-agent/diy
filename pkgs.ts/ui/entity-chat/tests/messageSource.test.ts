// messageSource.test.ts —— 用户消息「看源码」文本（2026-12-20 u36）：
// 用产出端同一个 userEnvelope，形状与模型实际收到的 chat 项一致（含 mentions / 跨房间 chat）。

import { describe, expect, it } from 'vitest';

import type { TimelineEntry } from '@diy-agent/chat-core';

import { userMessageSourceOf } from '../src/messageSource';

function userEntry(over: Partial<TimelineEntry> = {}): TimelineEntry {
    return {
        key: 'u-1',
        kind: 'user',
        turnId: 'turn-1',
        parts: [{ kind: 'text', text: '@3 发给他消息 给他打个招呼' }],
        streaming: false,
        author: { id: 'human:我', name: '我', color: '', role: 'human' },
        at: 1000,
        ...over,
    };
}

describe('userMessageSourceOf', () => {
    it('带 mentions 时输出展示用 YAML（与模型信封结构一致；缺省视图）', () => {
        const source = userMessageSourceOf(
            userEntry({
                mentions: [
                    {
                        kind: 'task',
                        number: 3,
                        id: 'task:t-003',
                        title: '已关闭的旧任务',
                        status: 'closed',
                    },
                ],
            }),
        );
        expect(source).toBe(
            [
                'chat:',
                '  - from: human:我',
                '    text: "@3 发给他消息 给他打个招呼"',
                '    mentions:',
                '      - kind: task',
                '        number: 3',
                '        id: task:t-003',
                '        title: 已关闭的旧任务',
                '        status: closed',
            ].join('\n'),
        );
    });

    it('跨房间消息带 chat 字段；没有 mentions 时不带那个键', () => {
        const source = userMessageSourceOf(
            userEntry({
                author: { id: 'bot:1', name: '任务树与多会话', color: '', role: 'bot' },
                parts: [{ kind: 'text', text: '你好呀' }],
                origin: { chatId: 'task:t-001', name: '任务树与多会话' },
            }),
        );
        expect(source).toContain('from: agent:任务树与多会话');
        expect(source).toContain('chat: 任务树与多会话');
        expect(source).not.toContain('mentions');
    });

    it('跨 bot 消息（assistant 条目 + origin）按来源房间/bot 还原模型读到的信封（u44）', () => {
        const source = userMessageSourceOf(
            userEntry({
                kind: 'assistant',
                author: { id: 'bot:diy', name: 'diy', color: '', role: 'bot' },
                parts: [{ kind: 'text', text: 'hello' }],
                origin: { chatId: '01a29612-5594-70df-a6e2-7ed589f72658', name: 'diy' },
            }),
        );
        expect(source).toBe(['chat:', '  - from: agent:diy', '    text: hello', '    chat: diy'].join('\n'));
    });

    it('非用户条目 / 空正文返回 undefined', () => {
        expect(userMessageSourceOf(userEntry({ kind: 'assistant' }))).toBeUndefined();
        expect(userMessageSourceOf(userEntry({ parts: [] }))).toBeUndefined();
    });
});
