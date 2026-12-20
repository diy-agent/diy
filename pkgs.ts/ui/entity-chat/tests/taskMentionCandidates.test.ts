// taskMentionCandidates.test.ts —— 输入框 `@` 的任务候选（2026-12-20）：
// 只收 task 且有合法编号；open 在前、closed 在后，同类按编号倒序。

import { describe, expect, it } from 'vitest';

import type { Chat } from '../src/model';
import { taskMentionCandidatesOf } from '../src/taskMentions';

function task(input: { id: string; number?: number; title?: string; status?: string; type?: string }): Chat {
    return {
        id: input.id,
        type: input.type ?? 'task',
        botId: 'bot',
        ...(input.number === undefined ? {} : { number: input.number }),
        ...(input.title === undefined ? {} : { title: input.title }),
        ...(input.status === undefined ? {} : { status: input.status }),
    } as unknown as Chat;
}

describe('taskMentionCandidatesOf', () => {
    it('只收 type=task 且有 number 的容器，带编号 / 标题 / 状态', () => {
        const chats = [
            task({ id: 'task:7', number: 7, title: '修复 mermaid 渲染', status: 'closed' }),
            task({ id: 'proj:diy', type: 'project', number: 99, title: '项目' }),
            task({ id: 'task:no-num', title: '还没编号' }),
            task({ id: 'task:23', number: 23, title: 'chat UI 任务提及', status: 'open' }),
        ];
        expect(taskMentionCandidatesOf(chats)).toEqual([
            {
                id: 'task:23',
                name: '23',
                isOwner: false,
                kind: 'task',
                number: 23,
                title: 'chat UI 任务提及',
                status: 'open',
            },
            {
                id: 'task:7',
                name: '7',
                isOwner: false,
                kind: 'task',
                number: 7,
                title: '修复 mermaid 渲染',
                status: 'closed',
            },
        ]);
    });

    it('open 在前、closed 在后，同类按编号倒序', () => {
        const chats = [
            task({ id: 'task:3', number: 3, title: '三', status: 'open' }),
            task({ id: 'task:9', number: 9, title: '九', status: 'closed' }),
            task({ id: 'task:5', number: 5, title: '五', status: 'open' }),
            task({ id: 'task:1', number: 1, title: '一', status: 'closed' }),
        ];
        expect(taskMentionCandidatesOf(chats).map((c) => c.number)).toEqual([5, 3, 9, 1]);
    });
});
