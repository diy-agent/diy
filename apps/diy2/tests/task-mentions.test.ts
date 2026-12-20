// task-mentions.test.ts —— `chat.chat` 发送时的 `@<n>` 解析（2026-12-20 u35）。
//
// 锁三件事：只收库里认得的任务号；带编号 / id / 标题 / 状态快照；同号多次出现去重一次。

import { describe, expect, it } from 'vitest';

import { parseTaskMentions } from '../server/app';

const TASKS = [
    { id: 'task:t-001', number: 1, title: '任务树与多会话', status: 'open' },
    { id: 'task:t-002', number: 2, title: '任务提及列表与 chip', status: 'closed' },
];

describe('parseTaskMentions', () => {
    it('把正文里的 `@1` 解析成结构化任务提及', () => {
        expect(parseTaskMentions('@1 发消息给他问他在干啥', TASKS)).toEqual([
            { kind: 'task', number: 1, id: 'task:t-001', title: '任务树与多会话', status: 'open' },
        ]);
    });

    it('多个提及按出现顺序，同一个号只算一次', () => {
        const parsed = parseTaskMentions('@2 先看，然后 @1，最后 @2 再确认', TASKS);
        expect(parsed.map((mention) => mention.number)).toEqual([2, 1]);
        expect(parsed[0]).toMatchObject({ id: 'task:t-002', title: '任务提及列表与 chip', status: 'closed' });
    });

    it('不存在的号 / 非提及写法一律不进 mentions', () => {
        expect(parseTaskMentions('@99 不存在 foo@1.com x@2', TASKS)).toEqual([]);
        expect(parseTaskMentions('普通一句话', TASKS)).toEqual([]);
    });
});
