// navWorkflow.test.tsx —— 「侧栏里怎么对待工作流 room」（2026-12-01 起，改过两次口径）。
//
// **现在的口径（2026-12-06 用户：「重新把工作流挂到导航树上任务下，现在太深了，很难用」
// +「workflow room 的状态也要提示出来，和任务的提示类似，要完整提示」）：**
//   · 工作流是**父容器（任务 / 项目）下面的一层子行**，在树里挂得住、点得进；
//   · 那一行要说得清状态：一行文字（`pending` 时说原因）+ 阶段进度 `2/6 · 评审`；
//   · 父容器没被画出来时（已关闭 / 已置顶）它落进「未归属」，入口不凭空消失。
//
// 与两次旧口径的对照（都在这份文件里被推翻过，写下来免得再走回头路）：
//   · 2026-12-05 `77857179`：一律不列 —— 代价是导航上彻底没有入口（用户 12-06 报太深）；
//   · 更早（`children.tsx` 初版）：按 `data.taskId` 找子行 —— 那个列已在迁移 055 删掉，
//     投影出来恒为字符串 `"undefined"`，所以「有意挂回去」时一行都挂不上。

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Sidebar } from '../src/components/Sidebar';
import { workflowRunsOf, workflowStageText, workflowStateText, type Room } from '../src/model';
import { actions, setDiy2Client } from '../src/store';

const rooms: Room[] = [
    { id: 'proj:diy', type: 'project', data: { name: 'diy', dir: '~/git/diy/diy' }, members: [] },
    {
        id: 'task:with-project',
        type: 'task',
        data: { title: '挂在项目下的任务', projectId: 'proj:diy', status: 'open' },
        members: [],
    },
    // 同一个任务跑过两次：列表按创建时间升序给（`listRooms`），界面取倒序 = 最新的在上
    {
        id: 'wf-old',
        type: 'workflow',
        data: {
            title: '挂在项目下的任务 · 工作流',
            runId: 'fl-old',
            ownerType: 'task',
            ownerId: 'task:with-project',
            status: 'completed',
            stageIndex: 4,
            stageTotal: 4,
            currentStageName: '结束',
        },
        members: [],
    },
    {
        id: 'wf-live',
        type: 'workflow',
        data: {
            title: '挂在项目下的任务 · 工作流',
            runId: 'fl-live',
            ownerType: 'task',
            ownerId: 'task:with-project',
            status: 'pending',
            reason: 'human_stage',
            stageIndex: 2,
            stageTotal: 4,
            currentStageName: '评审',
        },
        members: [],
    },
    // 没挂项目、但自己没关闭的任务：它和它的工作流都在「未归属」那块
    { id: 'task:orphan', type: 'task', data: { title: '孤儿任务', status: 'open' }, members: [] },
    {
        id: 'wf-orphan',
        type: 'workflow',
        data: {
            title: '孤儿任务 · 工作流',
            runId: 'fl-orphan',
            ownerType: 'task',
            ownerId: 'task:orphan',
            status: 'running',
            stageIndex: 1,
            stageTotal: 4,
            currentStageName: '实现',
        },
        members: [],
    },
    // 父任务已关闭（项目树里不画）：它的工作流落到「未归属」，入口不消失
    {
        id: 'task:closed',
        type: 'task',
        data: { title: '收工的任务', projectId: 'proj:diy', status: 'closed', closedAt: Date.now() - 3600_000 },
        members: [],
    },
    {
        id: 'wf-closed-parent',
        type: 'workflow',
        data: {
            title: '收工的任务 · 工作流',
            runId: 'fl-closed',
            ownerType: 'task',
            ownerId: 'task:closed',
            status: 'failed',
            stageIndex: 3,
            stageTotal: 4,
            currentStageName: '验证',
        },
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
    it('按 data.ownerId 取子行，新的在前（任务页的工作流 view 也用它）', () => {
        const task = rooms.find((room) => room.id === 'task:with-project')!;
        expect(workflowRunsOf(task, rooms).map((room) => room.id)).toEqual(['wf-live', 'wf-old']);
        // 不是任务也不是项目 → 没有子行（工作流不能再挂工作流）
        expect(workflowRunsOf(rooms.find((room) => room.id === 'wf-live')!, rooms)).toEqual([]);
    });

    it('状态文字：pending 说原因（等你处理），不说笼统的「搁置」', () => {
        expect(workflowStateText(rooms.find((room) => room.id === 'wf-live')!)).toBe('等你处理');
        expect(workflowStateText(rooms.find((room) => room.id === 'wf-orphan')!)).toBe('处理中');
        expect(workflowStateText(rooms.find((room) => room.id === 'wf-closed-parent')!)).toBe('失败');
    });

    it('阶段进度：「第几段 / 共几段 · 段名」', () => {
        expect(workflowStageText(rooms.find((room) => room.id === 'wf-live')!)).toBe('2/4 · 评审');
    });

    it('工作流挂在任务下面（点得进 /workflow/<runId>），任务挂在项目下面', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        expect(html).toContain('href="/workflow/fl-live"');
        expect(html).toContain('href="/workflow/fl-old"');
        expect(html).toContain('href="/workflow/fl-orphan"');
        // 父任务已关闭：子行落到「未归属」，而不是消失
        expect(html).toContain('href="/workflow/fl-closed"');
        // 容器照常在：加子行不该把任务 / 项目挤掉
        expect(html).toContain('href="/room/task/with-project"');
    });

    it('工作流行带状态与阶段：状态字 + 进度都上屏（用户：要完整提示）', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        expect(html).toContain('等你处理');
        expect(html).toContain('2/4 · 评审');
        expect(html).toContain('1/4 · 实现');
        expect(html).toContain('失败');
    });

    it('工作流不落进「未归属」两次 —— 父行下面有它，未归属就该没有', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        // `fl-live` 的父任务在项目树里；它出现在树里一次，不该再被孤儿块画一次
        expect(html.split('href="/workflow/fl-live"')).toHaveLength(2);
    });
});

// ── 父行在哪，子行就跟到哪（2026-12-06 真机踩到的第四个格子） ──────────────
//
// 真机现象：任务 #46 是**置顶**的 —— 它不在项目树里（`visibleInProjectTree` 把置顶的去掉），
// 于是它名下 4 个 run 全掉进了「未归属」，而置顶区那段一行子行都没画。
// 「挂回任务下」在这种情况下等于没生效。这里把三处（项目树 / 置顶区 / 未归属）的判据钉住。

describe('置顶任务的子行跟着它到置顶区', () => {
    const pinnedRooms: Room[] = [
        {
            id: 'task:pinned',
            type: 'task',
            data: { title: '置顶的任务', status: 'open', pinnedAt: 1_700_000_000_000 },
            members: [],
        },
        {
            id: 'wf-under-pinned',
            type: 'workflow',
            data: {
                title: '置顶的任务 · 工作流',
                runId: 'fl-pinned',
                ownerType: 'task',
                ownerId: 'task:pinned',
                status: 'running',
                stageIndex: 1,
                stageTotal: 3,
                currentStageName: '实现',
            },
            members: [],
        },
    ] as never;

    beforeEach(async () => {
        setDiy2Client({
            rooms: { list: async () => pinnedRooms as never },
            botProfiles: { list: async () => [] },
            models: {
                list: async () => ({ providers: [], configured: true, modelConfigPath: '', snapshotMissing: false }),
            },
            load: async () => ({ items: [], deliveries: [], asks: [], answeredAsks: [] }),
            watch: () => () => undefined,
            drafts: {
                list: async () => ({ drafts: [] }),
                put: async () => ({ updatedAt: 0 }),
                remove: async () => ({}),
            },
        } as never);
        actions.bootstrap();
        await new Promise((resolve) => setTimeout(resolve, 100));
    });

    it('置顶任务下面画得出它的 run，且不重复落在「未归属」', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        // 出现且只出现一次（置顶区里那次），没被孤儿块再画一遍
        expect(html.split('href="/workflow/fl-pinned"')).toHaveLength(2);
    });
});
