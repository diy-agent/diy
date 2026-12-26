// taskMentionCandidates.test.ts —— 输入框 `@` 的任务候选（2026-12-20）：
// 只收 task 且有合法编号；open 在前、closed 在后，同类按编号倒序。

import { describe, expect, it } from 'vitest';

import type { Chat } from '../src/model';
import {
    batchMentionCandidatesOf,
    entityMentionCandidatesOf,
    globalBotMentionCandidatesOf,
    globalMentionCandidatesOf,
    projectMentionCandidatesOf,
    refMentionCandidatesOf,
    requirementMentionCandidatesOf,
    taskMentionCandidatesOf,
} from '../src/taskMentions';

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

describe('2026-12-22 批 31 修改要求：面包屑上层 + # 不再收任务', () => {
    const chats = [
        { id: 'proj:diy', type: 'project', name: 'diy', botId: 'bot' },
        { id: 'task:55', type: 'task', projectId: 'proj:diy', number: 55, title: 'skills', status: 'open', botId: 'bot' },
        { id: 'task:56', type: 'task', projectId: 'proj:missing', number: 56, title: '孤儿任务', status: 'open', botId: 'bot' },
    ] as unknown as Chat[];

    it('任务候选带所属项目名（parent）：找得到项目才有', () => {
        const got = taskMentionCandidatesOf(chats);
        expect(got.find((c) => c.id === 'task:55')?.parent).toBe('diy');
        expect(got.find((c) => c.id === 'task:56')?.parent).toBeUndefined();
    });

    it('需求候选带所在批号（parent），不在批里的没有；批候选带状态', () => {
        const requirements = [
            { id: 'u89', number: 89, requirement: '统一引用形式\n细节', status: 'open' },
            { id: 'u1', number: 1, requirement: '孤儿需求', status: 'open' },
        ];
        const batches = [
            { id: '31', title: '统一引用', requirements: ['u89'], status: 'awaiting_accept' },
        ];
        const reqs = requirementMentionCandidatesOf(requirements, batches);
        expect(reqs[0]).toMatchObject({ kind: 'requirement', number: 89, parent: '31', title: '统一引用形式' });
        expect(reqs[1]?.parent).toBeUndefined();
        const batchesOut = batchMentionCandidatesOf(batches);
        expect(batchesOut[0]).toMatchObject({ kind: 'batch', number: 31, title: '统一引用', status: 'awaiting_accept' });
    });

    it('refMentionCandidatesOf 只给需求 + 批，不再收任务（任务走 @）', () => {
        const refs = refMentionCandidatesOf(
            [{ id: 'u89', number: 89, requirement: '统一引用形式', status: 'open' }],
            [{ id: '31', title: '统一引用', requirements: ['u89'], status: 'awaiting_accept' }],
        );
        expect(refs.map((c) => `${c.kind}:${c.id}`)).toEqual(['requirement:u89', 'batch:31']);
    });
});

describe('projectMentionCandidatesOf / entityMentionCandidatesOf', () => {
    it('项目候选收全部 project 容器，name = 项目名，按名字排', () => {
        const chats = [
            task({ id: 'proj:cops', type: 'project', title: 'cops' }),
            task({ id: 'proj:diy', type: 'project', title: 'diy' }),
            task({ id: 'task:7', number: 7, title: '任务' }),
        ];
        expect(projectMentionCandidatesOf(chats)).toEqual([
            { id: 'proj:cops', name: 'cops', isOwner: false, kind: 'project', title: 'cops' },
            { id: 'proj:diy', name: 'diy', isOwner: false, kind: 'project', title: 'diy' },
        ]);
    });

    it('全部候选 = 任务在前 + 项目 + 全局（覆盖全部任务 / 项目 bot，不只当前房）', () => {
        const chats = [
            task({ id: 'task:7', number: 7, title: '任务', status: 'open' }),
            task({ id: 'proj:diy', type: 'project', title: 'diy' }),
            task({ id: 'proj:cops', type: 'project', title: 'cops' }),
            task({ id: 'global:assistant', type: 'global', title: '全局助手' }),
        ];
        expect(globalMentionCandidatesOf(chats)).toEqual([
            { id: 'global:assistant', name: '全局助手', isOwner: false, kind: 'global', title: '全局助手' },
        ]);
        expect(entityMentionCandidatesOf(chats).map((c) => `${c.kind}:${c.id}`)).toEqual([
            'task:task:7',
            'project:proj:cops',
            'project:proj:diy',
            'global:global:assistant',
        ]);
    });

    it('全局助手（global bot 不进 chats）：从 botProfiles 拼 @ 候选并按 id 去重', () => {
        const chats = [task({ id: 'task:7', number: 7, title: '任务', status: 'open' })];
        const botGlobals = globalBotMentionCandidatesOf([
            { id: 'bot-global', name: '助手', type: 'global' },
            { id: 'bot-task', name: '某个任务', type: 'task' },
            { id: 'bot-proj', name: 'diy', type: 'project' },
        ]);
        expect(botGlobals).toEqual([
            { id: 'bot-global', name: '助手', isOwner: false, kind: 'global', title: '助手' },
        ]);
        expect(entityMentionCandidatesOf(chats, botGlobals).map((c) => `${c.kind}:${c.id}`)).toEqual([
            'task:task:7',
            'global:bot-global',
        ]);
        // chats 里已有同一全局容器时不重复
        const chatGlobals = [task({ id: 'bot-global', type: 'global', title: '助手' })];
        const merged = entityMentionCandidatesOf(chatGlobals, botGlobals);
        expect(merged.filter((c) => c.kind === 'global')).toHaveLength(1);
    });
});

describe('u97：同名项目用目录区分 @ 歧义', () => {
    const chats = [
        { id: 'proj:a', type: 'project', name: 'diy', dir: '~/git/diy/diy', botId: 'bot' },
        { id: 'proj:b', type: 'project', name: 'diy', dir: '~/git/diy/diy-v2', botId: 'bot' },
        { id: 'proj:c', type: 'project', name: 'cops', dir: '~/git/cops', botId: 'bot' },
        { id: 'task:a1', type: 'task', projectId: 'proj:a', number: 1, title: '甲', status: 'open', botId: 'bot' },
        { id: 'task:b2', type: 'task', projectId: 'proj:b', number: 2, title: '乙', status: 'open', botId: 'bot' },
        { id: 'task:c3', type: 'task', projectId: 'proj:c', number: 3, title: '丙', status: 'open', botId: 'bot' },
    ] as unknown as Chat[];

    it('重名项目候选带 dir；不重名不带', () => {
        const got = projectMentionCandidatesOf(chats);
        expect(got.find((c) => c.id === 'proj:a')?.dir).toBe('~/git/diy/diy');
        expect(got.find((c) => c.id === 'proj:b')?.dir).toBe('~/git/diy/diy-v2');
        expect(got.find((c) => c.id === 'proj:c')?.dir).toBeUndefined();
    });

    it('重名项目的任务面包屑 parent 带目录；不重名保持项目名', () => {
        const got = taskMentionCandidatesOf(chats);
        expect(got.find((c) => c.id === 'task:a1')?.parent).toBe('diy（~/git/diy/diy）');
        expect(got.find((c) => c.id === 'task:b2')?.parent).toBe('diy（~/git/diy/diy-v2）');
        expect(got.find((c) => c.id === 'task:c3')?.parent).toBe('cops');
    });
});
