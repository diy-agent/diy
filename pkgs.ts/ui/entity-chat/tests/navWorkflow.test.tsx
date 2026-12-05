// navWorkflow.test.tsx —— 「侧栏里怎么对待工作流 room」（2026-12-01 起，2026-12-05 改口径）。
//
// **现在的口径（77857179，用户 2026-12-05）：侧栏只放容器（项目 / 任务），工作流一个都不列。**
// 工作流是任务内部的执行，入口是任务页的「工作流」view，不在导航上多一层。
// 这份文件于是从「工作流子行画在谁下面」变成「工作流哪一格都不该出现」——
// 反过来锁：**任何**回归让它在侧栏冒出来，这里就红。
//
// 仍然保留 `workflowRunsOf` 的断言：它是「按 taskId 取子行」的纯函数，任务页的
// 工作流 view 还在用它，只是侧栏不用了。

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Sidebar } from '../src/components/Sidebar';
import { workflowRunsOf, workflowStatusLabel, type Room } from '../src/model';
import { actions, setDiy2Client } from '../src/store';

const rooms: Room[] = [
    { id: 'proj:diy', type: 'project', data: { name: 'diy', dir: '~/git/diy/diy' }, members: [] },
    {
        id: 'task:with-project',
        type: 'task',
        data: { title: '挂在项目下的任务', projectId: 'proj:diy', status: 'open' },
        members: [],
    },
    // 同一个任务跑过两次：列表按开始时间升序给（`listRooms`），界面取倒序 = 最新的在上
    {
        id: 'wf-old',
        type: 'workflow',
        data: { title: '挂在项目下的任务 · 工作流', taskId: 'task:with-project', status: 'aborted', cursor: 'dev' },
        members: [],
    },
    {
        id: 'wf-live',
        type: 'workflow',
        data: { title: '挂在项目下的任务 · 工作流', taskId: 'task:with-project', status: 'running', cursor: 'dev' },
        members: [],
    },
    // 没挂项目、但自己没关闭的任务：它和它的工作流都在「未归属」那块
    { id: 'task:orphan', type: 'task', data: { title: '孤儿任务', status: 'open' }, members: [] },
    {
        id: 'wf-orphan',
        type: 'workflow',
        data: { title: '孤儿任务 · 工作流', taskId: 'task:orphan', status: 'paused', cursor: 'review' },
        members: [],
    },
    // 父任务已关闭（项目树里不画）：它的工作流同样不该被画出来
    {
        id: 'task:closed',
        type: 'task',
        data: { title: '收工的任务', projectId: 'proj:diy', status: 'closed', closedAt: Date.now() - 3600_000 },
        members: [],
    },
    {
        id: 'wf-closed-parent',
        type: 'workflow',
        data: { title: '收工的任务 · 工作流', taskId: 'task:closed', status: 'done', cursor: 'review' },
        members: [],
    },
] as never;

const HOST = {
    open: true,
    onToggle: () => undefined,
    onCreateProject: () => undefined,
    onCreateTask: () => undefined,
    onRequestDelete: () => undefined,
    onOpenSettings: () => undefined,
};

const WORKFLOW_ROOM_IDS = ['wf-old', 'wf-live', 'wf-orphan', 'wf-closed-parent'];

beforeEach(async () => {
    setDiy2Client({
        rooms: { list: async () => rooms as never },
        botProfiles: { list: async () => [] },
        models: {
            list: async () => ({ providers: [], configured: true, modelConfigPath: '', snapshotMissing: false }),
        },
        load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
        watch: () => () => undefined,
        drafts: { list: async () => ({ drafts: [] }), put: async () => ({ updatedAt: 0 }), remove: async () => ({}) },
    } as never);
    actions.bootstrap();
    await new Promise((resolve) => setTimeout(resolve, 100));
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('侧栏与工作流 room', () => {
    it('按 data.taskId 取子行，新的在前；状态有中文说法（纯函数，任务页的工作流 view 仍在用）', () => {
        const task = rooms.find((room) => room.id === 'task:with-project')!;
        expect(workflowRunsOf(task, rooms).map((room) => room.id)).toEqual(['wf-live', 'wf-old']);
        expect(workflowStatusLabel(rooms.find((room) => room.id === 'wf-live')!)).toBe('运行中');
        // 不是任务 → 没有子行（工作流不能再挂工作流）
        expect(workflowRunsOf(rooms.find((room) => room.id === 'wf-live')!, rooms)).toEqual([]);
    });

    it('工作流 room 一个都不出现在侧栏（不挂在任务下，也不落进未归属）', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        for (const id of WORKFLOW_ROOM_IDS) {
            expect(html).not.toContain(`href="/room/${id}"`);
            expect(html).not.toContain(`href="/workflow/${id}"`);
        }
        // 容器照常在：摊平侧栏不该顺手把任务 / 项目也删了
        expect(html).toContain('href="/room/task/with-project"');
        expect(html).toContain('href="/room/task/orphan"');
    });

    it('侧栏里没有工作流图标 / 状态字（那两样只属于工作流 view 的卡片）', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        expect(html).not.toContain('lucide-workflow');
        expect(html).not.toContain('运行中');
    });
});
