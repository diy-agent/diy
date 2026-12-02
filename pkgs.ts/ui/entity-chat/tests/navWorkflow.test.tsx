// navWorkflow.test.tsx —— 「侧栏任务下出现工作流 room」（##46 需求，2026-12-01）。
//
// 三条事实要能一眼判：
//   1. 工作流 room 挂在**它的任务**下面（项目树里那一个任务），不是与任务并列的另一行；
//   2. 同一个 room 在侧栏里只出现一次（未归属那块不能把它再画一遍）；
//   3. 父任务自己不可见（已关闭）时它才落回「未归属」—— 入口不能凭空消失。
//
// 为什么用 SSR 字符串而不是 DOM：侧栏的验收本来就是「这一行画出来了吗、在谁下面」，
// `renderToStaticMarkup` 拿到的是真实组件树输出，不需要 jsdom + 异步流。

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
    // 父任务已关闭（项目树里不画）：它的工作流不能被一起藏起来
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

/** 只留 RoomRow 那一层的切片：从一个链接的位置往后截一行（`rowOf` 同款切分点） */
function rowOf(html: string, href: string): string {
    return html.split('class="group relative flex w-full').find((row) => row.includes(`href="${href}"`)) ?? '';
}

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

describe('任务下的工作流子节点', () => {
    it('按 data.taskId 取子行，新的在前；状态有中文说法', () => {
        const task = rooms.find((room) => room.id === 'task:with-project')!;
        expect(workflowRunsOf(task, rooms).map((room) => room.id)).toEqual(['wf-live', 'wf-old']);
        expect(workflowStatusLabel(rooms.find((room) => room.id === 'wf-live')!)).toBe('运行中');
        // 不是任务 → 没有子行（工作流不能再挂工作流）
        expect(workflowRunsOf(rooms.find((room) => room.id === 'wf-live')!, rooms)).toEqual([]);
    });

    it('工作流行画在它的任务下面，而不是与任务并列', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        const taskAt = html.indexOf('href="/room/task/with-project"');
        const liveAt = html.indexOf('href="/room/wf-live"');
        expect(taskAt).toBeGreaterThan(-1);
        expect(liveAt).toBeGreaterThan(taskAt);
        // 子行在任务行之后、并且在「未归属」那块之前（未归属是最后一块）：
        // 位置关系就是「挂在谁下面」这件事本身
        expect(liveAt).toBeLessThan(html.indexOf('未归属'));
        // 两次运行都画出来，且最新的在上
        expect(html.indexOf('href="/room/wf-old"')).toBeGreaterThan(liveAt);
    });

    it('工作流行：图标 + 名字「工作流」+ 状态，没有置顶/关闭/删除这些任务动作', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        const row = rowOf(html, '/room/wf-live');
        expect(row).toContain('lucide-workflow');
        expect(row).toContain('>工作流<');
        expect(row).toContain('运行中');
        // 任务才有的动作：关闭 / 置顶 / 删除（工作流的 status 不是 open/closed 那套）
        expect(row).not.toContain('关闭任务');
        expect(row).not.toContain('置顶');
        expect(row).not.toContain('删除任务');
    });

    it('同一个工作流 room 只出现一次（未归属不重复画父任务已画过的）', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        for (const id of ['wf-live', 'wf-old', 'wf-orphan']) {
            expect(html.split(`href="/room/${id}"`)).toHaveLength(2);
        }
    });

    it('父任务已关闭（树里不画）时，工作流落回「未归属」，入口不丢', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        const orphansAt = html.indexOf('未归属');
        expect(orphansAt).toBeGreaterThan(-1);
        expect(html.indexOf('href="/room/wf-closed-parent"')).toBeGreaterThan(orphansAt);
    });
});
