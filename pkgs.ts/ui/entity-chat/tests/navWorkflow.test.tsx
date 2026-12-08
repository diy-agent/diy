// navWorkflow.test.tsx —— 「侧栏里怎么对待工作流 room」（2026-12-01 起，改过两次口径）。
//
// **现在的口径（2026-12-06 晚用户七条一起裁；2026-12-08 补第二句「包括完成和取消的」）：**
//   · 工作流是**父容器（任务 / 项目）下面的一层子行**，在树里挂得住、点得进；
//   · 点进去是**它自己的独立页** `/workflow/<runId>`（2026-12-07 用户：「挂在的 flow 链接改回
//     显示独立 flow 页面，不要包含在 task 页面里了」）；不再生成任务页的子 URL；
//   · **导航行不显示状态文字**（用户：「导航栏 flow 不要显示文字状态，只显示当前错误/未读/ask
//     审批等核心信息，和任务同构」）—— 状态 / 阶段进 `title` 悬停，不占行内空间；
//   · **已关闭的 run 不列**（2026-12-06 用户：「导航栏请过滤掉已完成的工作流」；
//     2026-12-08 补齐：「应隐藏已关闭的包括完成和取消的」）——`completed` **和** `cancelled`
//     都不进树；`failed` 留着（那是「停在那儿、可能要救」的信息）；
//   · 父容器没被画出来时（已关闭 / 已置顶）它落进「未归属」，入口不凭空消失。
//
// 与两次旧口径的对照（都在这份文件里被推翻过，写下来免得再走回头路）：
//   · 2026-12-05 `77857179`：一律不列 —— 代价是导航上彻底没有入口（用户 12-06 报太深）；
//   · 更早（`children.tsx` 初版）：按 `data.taskId` 找子行 —— 那个列已在迁移 055 删掉，
//     投影出来恒为字符串 `"undefined"`，所以「有意挂回去」时一行都挂不上。

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Sidebar } from '../src/components/Sidebar';
import { navInkOf, workflowRunsOf, workflowStageText, workflowStateText, type Room } from '../src/model';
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
    // 父任务已关闭、run 也已完成：哪一块都不该再列（2026-12-06 用户：导航过滤已完成）
    {
        id: 'wf-closed-done',
        type: 'workflow',
        data: {
            title: '收工的任务 · 已完成的运行',
            runId: 'fl-closed-done',
            ownerType: 'task',
            ownerId: 'task:closed',
            status: 'completed',
            stageIndex: 4,
            stageTotal: 5,
            currentStageName: '结束',
        },
        members: [],
    },
    // 取消同样算「关闭」（2026-12-08 用户：「包括完成和取消的」）。
    // 父任务**还开着**，所以这一条走的是 `workflowRunsOf` 那条路（上一条走的是「未归属」）。
    {
        id: 'wf-cancelled',
        type: 'workflow',
        data: {
            title: '挂在项目下的任务 · 已取消的运行',
            runId: 'fl-cancelled',
            ownerType: 'task',
            ownerId: 'task:with-project',
            status: 'cancelled',
            reason: 'manual',
            stageIndex: 1,
            stageTotal: 4,
            currentStageName: '实现',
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
    it('按 data.ownerId 取子行，新的在前；已关闭（完成 / 取消）的 run 不列', () => {
        const task = rooms.find((room) => room.id === 'task:with-project')!;
        // `wf-old` 是 completed、`wf-cancelled` 是 cancelled：两个都不进导航
        //（2026-12-06「过滤已完成」+ 2026-12-08「包括完成和取消的」）
        expect(workflowRunsOf(task, rooms).map((room) => room.id)).toEqual(['wf-live']);
        // 不是任务也不是项目 → 没有子行（工作流不能再挂工作流）
        expect(workflowRunsOf(rooms.find((room) => room.id === 'wf-live')!, rooms)).toEqual([]);
    });

    it('状态文字：pending 说原因（等你处理），不说笼统的「搁置」', () => {
        expect(workflowStateText(rooms.find((room) => room.id === 'wf-live')!)).toBe('等你处理');
        expect(workflowStateText(rooms.find((room) => room.id === 'wf-orphan')!)).toBe('处理中');
        expect(workflowStateText(rooms.find((room) => room.id === 'wf-closed-parent')!)).toBe('失败');
    });

    it('图标颜色只上两种：出错 rose、卡在人这儿 amber', () => {
        const wf = (data: Record<string, unknown>): Room =>
            ({
                id: 'x',
                type: 'workflow',
                data: { ownerType: 'task', ownerId: 'task:with-project', ...data },
                members: [],
            }) as never;
        // 失败 = 问题色
        expect(navInkOf(wf({ status: 'failed' }), false)).toContain('rose');
        // 上一轮出错（broken）与流程状态无关也上色
        expect(navInkOf(wf({ status: 'running' }), true)).toContain('rose');
        // 「卡在人这儿」的两种都要 amber —— 这两个是 `reason` 的**全部生产者**
        // （flow.ts 的 tick / afterPass；见 model.ts 那张清单的 ②）
        expect(navInkOf(wf({ status: 'pending', reason: 'human_stage' }), false)).toContain('amber');
        expect(navInkOf(wf({ status: 'pending', reason: 'manual' }), false)).toContain('amber');
        // 人自己按的暂停 / 停工不上色（再催一遍就是噪音）
        expect(navInkOf(wf({ status: 'pending', reason: 'interrupted' }), false)).toBe('text-muted-foreground');
        expect(navInkOf(wf({ status: 'pending', reason: 'stopped' }), false)).toBe('text-muted-foreground');
        /*
         * `no_report` **不在**上色名单里（2026-12-08 评审打回）：全仓没有任何代码写这个
         * reason，给它上色等于一条永不生效的分支。钉住它，是防止有人凭「类型里有这个值」
         * 又把它加回去 —— 要加先给它一个生产者。
         */
        expect(navInkOf(wf({ status: 'pending', reason: 'no_report' }), false)).toBe('text-muted-foreground');
        // 在跑不上色（它有自己的呼吸点）
        expect(navInkOf(wf({ status: 'running' }), false)).toBe('text-muted-foreground');
    });

    it('阶段进度：「第几段 / 共几段 · 段名」', () => {
        expect(workflowStageText(rooms.find((room) => room.id === 'wf-live')!)).toBe('2/4 · 评审');
    });

    it('点一条 run 进的是它自己的独立页（/workflow/<runId>）', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        // 父任务在项目树里：run 挂在它下面，点进去仍是独立的工作流页
        expect(html).toContain('href="/workflow/fl-live"');
        // 父任务已关闭（树里不画）：子行落到「未归属」，入口照样指到独立页
        expect(html).toContain('href="/workflow/fl-closed"');
        // 孤儿任务的 run 同理
        expect(html).toContain('href="/workflow/fl-orphan"');
        // 已完成的 run 不再出现在导航里
        expect(html).not.toContain('/workflow/fl-old');
        // 取消的同样不出现（用户 2026-12-08：「包括完成和取消的」）
        expect(html).not.toContain('/workflow/fl-cancelled');
        // 父容器已关闭（落在「未归属」）的已完成 run 同样不列 —— 两处是同一口径
        expect(html).not.toContain('/workflow/fl-closed-done');
        // 容器照常在：加子行不该把任务 / 项目挤掉
        expect(html).toContain('href="/room/task/with-project"');
    });

    it('导航行不放状态文字：状态与阶段只进 title 悬停（用户：和任务同构，别乱显示）', () => {
        const html = renderToStaticMarkup(<Sidebar {...HOST} />);
        // 行内不再有那两枚胶囊：正文里找不到裸的阶段文字（只可能出现在属性 / 悬停里）
        expect(html).not.toContain('>2/4 · 评审<');
        expect(html).not.toContain('>1/4 · 实现<');
        expect(html).not.toContain('>等你处理<');
        // 但完整提示还在：悬停的 title 上说得清「跑到哪、卡在等谁」
        expect(html).toContain('（等你处理）');
        expect(html).toContain('（2/4 · 评审）');
        expect(html).toContain('（1/4 · 实现）');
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
