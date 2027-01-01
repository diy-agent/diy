// @vitest-environment happy-dom
// honeycomb.test.tsx —— 侧栏蜂窝：五态主状态（u85）+ 只画 open（u83）+ 租约广播订阅（u84）
// + 第三档「多行丰富」大头像式（u86）。
//
// 判据：
//   · 一格 = 一个**未归档** Work；closed 不占格子；
//   · 主状态优先级（u85）：出错红 > 待答 ? > 在跑绿闪 > 已开工淡 > 未开工空框；
//     worker 活动读服务端按 Work 投影的 `worksWorker.list().activity`；
//   · 有 worker 会话（lease.sessionId）即可点开（沿用 diy:open-worker）；
//   · 收到项目房 `worker.changed` / 重连 `ready` 立即重拉 worksWorker.list；别的 kind 不重拉；
//   · 5s 轮询降为兜底（没有广播时仍会刷）；
//   · rich：首字母块带 bot 颜色；环（绿闪 / 红边 / sky）与角标（? / 沙漏）可同时出现；
//     hover 给全（work 标题 + worker 名 + 状态 + 最后活动）；点击开 worker 会话。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Chat } from '../src/model';
import type { NavContext } from '../src/nav';
import type { HoneyDensity } from '../src/nav/honeyDensity';

const mocks = vi.hoisted(() => ({
    watch: vi.fn(),
    list: vi.fn(),
    refresh: vi.fn(),
    chats: [] as Chat[],
    works: [] as Chat[],
    /** workId → WorkItem 行（只用到 status；支持待验收推导） */
    boards: {} as Record<string, Array<{ status?: string }>>,
    bots: {} as Record<string, { name?: string; color?: string }>,
    density: 'two-line' as HoneyDensity,
    selectedChat: undefined as Chat | undefined,
    activity: {
        listener: null as null | ((frame: { chats: Array<{ id: string; botIds: string[] }> }) => void),
    },
}));

vi.mock('../src/store', () => ({
    diy: {
        watch: mocks.watch,
        worksWorker: { list: mocks.list },
        workItems: {
            boards: (ids: string[]) =>
                Promise.resolve({
                    boards: Object.fromEntries(ids.map((id) => [id, { rows: mocks.boards[id] ?? [] }])),
                }),
        },
        subscribeActivity: (listener: (frame: { chats: Array<{ id: string; botIds: string[] }> }) => void) => {
            mocks.activity.listener = listener;
            return () => {
                mocks.activity.listener = null;
            };
        },
    },
    actions: { refresh: mocks.refresh, refreshSessions: () => undefined },
    useProviders: () => [],
    useSessionInfoOf: () => undefined,
    useSessionModelOf: () => '',
    useSessionCacheOf: () => undefined,
    useChats: () => mocks.chats,
    useWorks: () => mocks.works,
    useBots: () => mocks.bots,
    useSelectedChat: () => mocks.selectedChat,
}));
vi.mock('../src/components/ChatRow', () => ({ ChatRow: () => null }));
vi.mock('../src/nav/honeyDensity', () => ({ useHoneyDensity: () => mocks.density }));

const { cellsOf, cellStateOf, cellTagsOf, projectsSource, richLabelOf } = await import('../src/nav/projects');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function work(id: string, title: string, status = 'open', projectId = 'proj:diy', extra: Record<string, unknown> = {}): Chat {
    // 真实的 works.list 行总带 ownerBotId（#347 u1：有执行者 = 已开工事实之一）
    return { id, type: 'task', title, projectId, status, ownerBotId: 'bot-owner', ...extra } as unknown as Chat;
}

/** 未开工的最小 Work（三样事实全没有：无执行者、无 WorkItem、无活动） */
function todoWork(id: string, title: string): Chat {
    return work(id, title, 'open', 'proj:diy', { ownerBotId: null });
}

function project(id: string, name: string): Chat {
    return { id, type: 'project', name } as unknown as Chat;
}

function ctxOf(): NavContext {
    return {
        open: true,
        address: {} as never,
        host: {
            onCreateProject: () => undefined,
            onCreateWork: () => undefined,
            onRequestDelete: () => undefined,
            onExpandSidebar: () => undefined,
        },
    };
}

const LEASE_ACTIVE = { id: 'wl-1', workId: 'w-run', sessionId: 'sess-run', status: 'active', workerBotId: 'b1' };
const LEASE_RELEASED = { id: 'wl-2', workId: 'w-paused', sessionId: 'sess-paused', status: 'released', workerBotId: 'b2' };

describe('cellStateOf：视觉选色优先级（#347 u1：事实+多标签；cellTagsOf 才是语义）', () => {
    const active = { id: 'wl', workId: 'w', sessionId: 's', status: 'active' };

    it('出错 red 压过待答 / 在跑（语义标签三个都在）', () => {
        const input = { activity: { broken: true, pendingAsks: 2, running: true } };
        expect(cellStateOf(input)).toBe('error');
        expect(cellTagsOf(input)).toEqual(['error', 'asking', 'running', 'unstarted']);
    });

    it('待答压过在跑 / 已开工', () => {
        expect(cellStateOf({ activity: { pendingAsks: 1, running: true } })).toBe('asking');
        expect(cellStateOf({ activity: { pendingAsks: 1 }, hasExecutor: true })).toBe('asking');
    });

    it('在跑只认 activity.running（真有一轮在跑）', () => {
        expect(cellStateOf({ activity: { running: true } })).toBe('running');
        expect(cellStateOf({ activity: { running: true }, updatedAt: 1000 })).toBe('running');
    });

    it('租约 active 但没在跑（刚派完 worker）不算在跑 → paused（不闪）', () => {
        expect(cellStateOf({ lease: active, hasExecutor: true })).toBe('paused');
        expect(cellStateOf({ lease: active, hasExecutor: true, activity: { running: false } })).toBe('paused');
        expect(cellStateOf({ lease: active, hasExecutor: true, activity: { queued: 1 } })).toBe('paused');
    });

    it('开工口径统一（#347 u1）：租约不参与开工；有执行者 ∨ 有 WorkItem ∨ 有活动 才 paused，三样全无 unstarted', () => {
        expect(cellStateOf({ lease: active })).toBe('unstarted'); // 只有租约 → 不算开工
        expect(cellStateOf({ hasExecutor: true })).toBe('paused');
        expect(cellStateOf({ itemsTotal: 1, itemsOpen: 1 })).toBe('paused');
        expect(cellStateOf({ updatedAt: 1000 })).toBe('paused');
        expect(cellStateOf({ lastActivityAt: 1000 })).toBe('paused');
        expect(cellStateOf({})).toBe('unstarted');
        expect(cellTagsOf({})).toEqual(['unstarted']);
        expect(cellTagsOf({ hasExecutor: true })).toEqual(['started']);
    });

    it('待验收 + 待审 并存（不互相吞）：视觉取 awaiting，hover 标签两个都在', () => {
        const input = { itemsTotal: 3, itemsOpen: 0, reviewState: 'pending' };
        expect(cellTagsOf(input)).toEqual(['awaiting', 'reviewing', 'started']);
        expect(cellStateOf(input)).toBe('awaiting');
    });
});

describe('cellsOf：只画 open + 五态 + worker 信息（u83 / u85）', () => {
    it('closed 的 Work 不再占格子（历史区已有入口）', () => {
        const cells = cellsOf('proj:diy', [work('w-open', '未归档'), work('w-closed', '已归档', 'closed')], []);
        expect(cells.map((cell) => cell.workId)).toEqual(['w-open']);
        expect(cells[0]).toMatchObject({ state: 'paused', clickable: false, tags: ['started'] });
    });

    it('基础五态：空框 unstarted / 淡实心 paused / 亮绿闪 running（有 session 可点）', () => {
        const works = [
            todoWork('w-todo', '没派过活'),
            work('w-paused', '干过又停了'),
            work('w-run', '现在在跑'),
            work('w-other', '别的项目的', 'open', 'proj:other'),
        ];
        const leases = [
            LEASE_RELEASED,
            LEASE_ACTIVE,
            { id: 'wl-x', workId: 'w-other', sessionId: 'sess-x', status: 'active' },
        ];
        // 在跑只认 activity.running（与主 bot 的 running 同口径）
        const cells = cellsOf('proj:diy', works, leases, { 'w-run': { running: true } });
        // 只包含本项目的 Work（w-other 不属于 proj:diy）
        expect(cells.map((cell) => cell.workId)).toEqual(['w-todo', 'w-paused', 'w-run']);
        const byId = new Map(cells.map((cell) => [cell.workId, cell]));
        expect(byId.get('w-todo')).toMatchObject({ state: 'unstarted', clickable: false });
        // u85：有 worker 会话（哪怕已停工）就能点开 worker 会话 —— 出错 / 待答格也才点得动
        expect(byId.get('w-paused')).toMatchObject({ state: 'paused', clickable: true });
        expect(byId.get('w-run')).toMatchObject({ state: 'running', clickable: true });
        expect(byId.get('w-todo')!.label).toContain('未开工');
        expect(byId.get('w-paused')!.label).toContain('当前没在跑');
        expect(byId.get('w-run')!.label).toContain('worker 在跑');
        expect(byId.get('w-run')!.lease).toEqual(LEASE_ACTIVE);
    });

    it('worker 活动把格子画成 出错 / 待答 / 在跑（u85）', () => {
        const works = [work('w-err', '出错了'), work('w-ask', '等我答'), work('w-live', '又跑起来了')];
        const leases = [
            { id: 'wl-e', workId: 'w-err', sessionId: 's-err', status: 'active', workerBotId: 'b-err' },
            { id: 'wl-a', workId: 'w-ask', sessionId: 's-ask', status: 'active', workerBotId: 'b-ask' },
            { id: 'wl-l', workId: 'w-live', sessionId: 's-live', status: 'released', workerBotId: 'b-live' },
        ];
        const activity = {
            'w-err': { broken: true, running: true, pendingAsks: 1 },
            'w-ask': { pendingAsks: 2, running: true },
            'w-live': { running: true, queued: 1 },
        };
        const cells = cellsOf('proj:diy', works, leases, activity);
        const byId = new Map(cells.map((cell) => [cell.workId, cell]));
        expect(byId.get('w-err')).toMatchObject({ state: 'error' });
        expect(byId.get('w-ask')).toMatchObject({ state: 'asking' });
        expect(byId.get('w-live')).toMatchObject({ state: 'running' });
        expect(byId.get('w-err')!.label).toContain('worker 出错');
        expect(byId.get('w-ask')!.label).toContain('worker 待答');
        expect(byId.get('w-ask')!.label).toContain('2 个提问');
        expect(byId.get('w-err')!.activity).toEqual(activity['w-err']);
    });

    it('取最新一张租约（fencing token 大的 / 更新的）：老 worker 的活动不挂在 Work 上', () => {
        const works = [work('w1', '重派过')];
        const leases = [
            { id: 'wl-old', workId: 'w1', sessionId: 's-old', status: 'revoked', fencingToken: 1, createdAt: 100 },
            { id: 'wl-new', workId: 'w1', sessionId: 's-new', status: 'active', fencingToken: 2, createdAt: 200 },
        ];
        const cells = cellsOf('proj:diy', works, leases, { w1: { pendingAsks: 1 } });
        expect(cells[0]!.lease?.id).toBe('wl-new');
        expect(cells[0]!.state).toBe('asking');
    });

    it('worker 名 / 颜色 / 最后活动：丰富格 hover 与头像块的数据（u86）', () => {
        const works = [work('w1', '蜂巢格子', 'open', 'proj:diy', { lastActivityAt: 1_700_000_000_000 })];
        const leases = [{ ...LEASE_ACTIVE, workId: 'w1', workerBotId: 'b1' }];
        const bots = { b1: { name: 'bot', color: '#fbbf24' } };
        const cells = cellsOf('proj:diy', works, leases, { w1: { running: true } }, bots);
        expect(cells[0]!.workerName).toBe('worker'); // bots 表里算出的 'bot' 换成更说得清的 'worker'
        expect(cells[0]!.workerColor).toBe('#fbbf24');
        expect(cells[0]!.lastActivityAt).toBe(1_700_000_000_000);
        const label = richLabelOf(cells[0]!, 1_700_000_600_000);
        expect(label).toContain('蜂巢格子');
        expect(label).toContain('worker worker');
        expect(label).toContain('worker 在跑');
        expect(label).toContain('最后活动');
        // 自定义 worker 名照用
        const named = cellsOf(
            'proj:diy',
            works,
            leases,
            { w1: { running: true } },
            { b1: { name: '代码工', color: '#7cc4ff' } },
        );
        expect(named[0]!.workerName).toBe('代码工');
        expect(richLabelOf(named[0]!, 1_700_000_600_000)).toContain('worker 代码工');
    });

    it('在跑但没有 sessionId：仍算在跑但不可点', () => {
        const cells = cellsOf(
            'proj:diy',
            [work('w-run', '在跑没 session')],
            [{ id: 'wl-1', workId: 'w-run', status: 'active' }],
            { 'w-run': { running: true } },
        );
        expect(cells[0]).toMatchObject({ state: 'running', clickable: false });
        expect(cells[0]!.label).toContain('不可点');
    });

    it('开工口径统一（#347 u1）：只有租约历史不算开工；有执行者 / 有 WorkItem / 有活动 算已开工', () => {
        const cells = cellsOf(
            'proj:diy',
            [todoWork('w-todo', '没开工'), work('w-owner', '有执行者'), work('w-item', '有 WorkItem')],
            [
                { id: 'wl-a', workId: 'w-todo', sessionId: 's-a', status: 'expired' },
                { id: 'wl-b', workId: 'w-item', sessionId: 's-b', status: 'revoked' },
            ],
            {},
            {},
            { 'w-item': { total: 1, open: 1 } },
        );
        const byId = new Map(cells.map((cell) => [cell.workId, cell]));
        expect(byId.get('w-todo')).toMatchObject({ state: 'unstarted', tags: ['unstarted'], clickable: true });
        expect(byId.get('w-owner')).toMatchObject({ state: 'paused', tags: ['started'] });
        expect(byId.get('w-item')).toMatchObject({ state: 'paused', tags: ['started'] });
    });

    it('#310 u2：WorkItem 全 done/closed → 待验收（即使没 worker 会话 / 没租约）', () => {
        const cells = cellsOf(
            'proj:diy',
            [work('w-308', 'A 股 5 分钟线接入')],
            [],
            {},
            {},
            { 'w-308': { total: 3, open: 0 } },
        );
        expect(cells[0]).toMatchObject({ state: 'awaiting', clickable: false });
        expect(cells[0]!.label).toContain('待验收');
        expect(cells[0]!.label).toContain('WorkItem 已全部完成');
        // rich hover 也给全（标题 + 待验收 + 最后活动）
        expect(richLabelOf(cells[0]!, 1_700_000_000_000)).toContain('待验收');
    });

    it('#310 u1/u2：待审（review_state=pending）与评审未结论（abandoned）按同一条推导排序', () => {
        const works = [
            work('w-review', '待复核', 'open', 'proj:diy', { reviewState: 'pending' }),
            work('w-abandoned', '评审未结论', 'open', 'proj:diy', { reviewState: 'abandoned' }),
        ];
        const leases = [
            { id: 'wl-r', workId: 'w-review', sessionId: 's-r', status: 'released' },
            { id: 'wl-a', workId: 'w-abandoned', sessionId: 's-a', status: 'released' },
        ];
        const cells = cellsOf('proj:diy', works, leases, {}, {}, {
            'w-review': { total: 1, open: 1 },
            'w-abandoned': { total: 1, open: 1 },
        });
        expect(cells.map((cell) => cell.state)).toEqual(['reviewing', 'paused']);
        expect(cells[0]!.label).toContain('待审');
        // abandoned 不会把 open Work 伪装成「已归档 / 已放弃」
        expect(richLabelOf(cells[1]!, 1_700_000_000_000)).toContain('评审态：评审未结论');
        expect(richLabelOf(cells[1]!, 1_700_000_000_000)).not.toContain('已放弃');
    });
});

describe('ProjectsBlock 蜂窝：订阅 worker.changed 即时刷新', () => {
    let container: HTMLDivElement;
    let root: Root;
    let listeners: Map<string, (event: { kind: string }) => void>;
    let unsubs: Array<ReturnType<typeof vi.fn>>;

    beforeEach(() => {
        mocks.refresh.mockClear();
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        listeners = new Map();
        unsubs = [];
        mocks.watch.mockReset();
        mocks.list.mockReset();
        mocks.density = 'two-line';
        mocks.boards = {};
        mocks.chats = [project('proj:diy', 'diy')];
        mocks.works = [work('w-run', '在跑'), todoWork('w-todo', '没开工'), work('w-closed', '归档了', 'closed')];
        mocks.bots = {};
        mocks.watch.mockImplementation((chatId: string, cb: (event: { kind: string }) => void) => {
            listeners.set(chatId, cb);
            const unsub = vi.fn();
            unsubs.push(unsub);
            return unsub;
        });
    });

    afterEach(() => {
        try {
            act(() => root.unmount());
        } catch {
            /* 用例里已卸载过 */
        }
        container.remove();
    });

    async function mount(): Promise<void> {
        await act(async () => {
            root.render(projectsSource.render(ctxOf()));
            await Promise.resolve();
        });
    }

    it('挂载拉一次并画五态（只画 open）；worker.changed / ready 重拉；别的 kind 不重拉', async () => {
        mocks.list.mockResolvedValue({
            workers: [LEASE_ACTIVE, LEASE_RELEASED],
            activity: { 'w-run': { running: true } },
        });
        await mount();
        expect(mocks.list).toHaveBeenCalledTimes(1);
        expect(mocks.watch).toHaveBeenCalledWith('proj:diy', expect.any(Function));

        const cells = [...container.querySelectorAll<HTMLElement>('[data-honey-cell]')];
        // 只画两条 open Work（closed 不占格子）
        expect(cells.map((cell) => [cell.dataset['honeyWork'], cell.dataset['honeyCell']])).toEqual([
            ['w-run', 'running'],
            ['w-todo', 'unstarted'],
        ]);
        // hover 文案把五态与归档规则说清楚
        const comb = container.querySelector<HTMLElement>('[data-honeycomb="below"]');
        expect(comb?.getAttribute('title')).toContain('亮绿闪');
        expect(comb?.getAttribute('title')).toContain('淡实心');
        expect(comb?.getAttribute('title')).toContain('空框');
        expect(comb?.getAttribute('title')).toContain('出错');
        expect(comb?.getAttribute('title')).toContain('待答');
        expect(comb?.getAttribute('title')).toContain('已归档的不占格子');

        const listener = listeners.get('proj:diy')!;
        await act(async () => listener({ kind: 'item' }));
        expect(mocks.list).toHaveBeenCalledTimes(1);

        await act(async () => listener({ kind: 'worker.changed' }));
        expect(mocks.list).toHaveBeenCalledTimes(2);

        await act(async () => listener({ kind: 'ready' }));
        expect(mocks.list).toHaveBeenCalledTimes(3);

        // Work 增删改 / 验收 / 归档 → 重拉 works 投影（蜂窝只画未归档 Work）
        mocks.refresh.mockClear();
        await act(async () => listener({ kind: 'ledger.changed' }));
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
        expect(mocks.list).toHaveBeenCalledTimes(3);

        act(() => root.unmount());
        expect(unsubs).toHaveLength(1);
        expect(unsubs[0]).toHaveBeenCalledTimes(1);
    });

    it('全局活动流报 worker 会话在跑 / 停：蜂窝即时变 running / 回去（不等 5s 轮询）', async () => {
        mocks.list.mockResolvedValue({
            workers: [LEASE_ACTIVE],
            activity: { 'w-run': { running: false } },
        });
        await mount();
        const cellState = (): string | undefined =>
            container.querySelector<HTMLElement>('[data-honey-work="w-run"]')?.dataset['honeyCell'];
        expect(cellState()).toBe('paused');
        expect(mocks.list).toHaveBeenCalledTimes(1);

        await act(async () => {
            mocks.activity.listener?.({ chats: [{ id: 'sess-run', botIds: ['b1'] }] });
        });
        expect(cellState()).toBe('running');
        expect(mocks.list).toHaveBeenCalledTimes(1);

        await act(async () => {
            mocks.activity.listener?.({ chats: [] });
        });
        expect(cellState()).toBe('paused');
        expect(mocks.list).toHaveBeenCalledTimes(1);
    });

    it('paused 格画出来了（有租约历史）；有 worker 会话的格（run / paused）可点，unstarted 不可点', async () => {
        mocks.works = [work('w-run', '在跑'), work('w-paused', '停工'), todoWork('w-todo', '没开工')];
        mocks.list.mockResolvedValue({
            workers: [LEASE_ACTIVE, LEASE_RELEASED],
            activity: { 'w-run': { running: true } },
        });
        await mount();
        const cells = [...container.querySelectorAll<HTMLElement>('[data-honey-cell]')];
        expect(cells.map((cell) => cell.dataset['honeyCell'])).toEqual(['running', 'paused', 'unstarted']);

        const opened: Array<unknown> = [];
        const onOpen = (event: Event): void => opened.push((event as CustomEvent).detail);
        // 点 subbot 格子同时发“聚焦工作视图里的那张 bot 卡”请求（2026-12-31 Work #311）
        const focused: Array<unknown> = [];
        const onFocus = (event: Event): void => focused.push((event as CustomEvent).detail);
        window.addEventListener('diy:open-worker', onOpen);
        window.addEventListener('diy:focus-bot', onFocus);
        try {
            cells[2]!.click(); // unstarted：没有 worker 会话，不可点
            expect(opened).toHaveLength(0);
            expect(focused).toHaveLength(0);
            cells[1]!.click(); // paused：有 worker 会话，点开
            expect(opened).toEqual([LEASE_RELEASED]);
            expect(focused).toEqual([{ kind: 'worker', id: 'sess-paused' }]);
            cells[0]!.click(); // running：点开 worker 会话
            expect(opened).toEqual([LEASE_RELEASED, LEASE_ACTIVE]);
            expect(focused).toEqual([
                { kind: 'worker', id: 'sess-paused' },
                { kind: 'worker', id: 'sess-run' },
            ]);
        } finally {
            window.removeEventListener('diy:open-worker', onOpen);
            window.removeEventListener('diy:focus-bot', onFocus);
        }
    });

    it('服务端 activity 的出错 / 待答状态画进小格（u85）', async () => {
        mocks.works = [work('w-run', '在跑'), work('w-err', '出错'), work('w-ask', '待答')];
        mocks.list.mockResolvedValue({
            workers: [
                LEASE_ACTIVE,
                { id: 'wl-e', workId: 'w-err', sessionId: 's-err', status: 'active', workerBotId: 'b-e' },
                { id: 'wl-a', workId: 'w-ask', sessionId: 's-ask', status: 'active', workerBotId: 'b-a' },
            ],
            activity: {
                'w-run': { running: true, queued: 0, pendingAsks: 0, unread: 0, broken: false },
                'w-err': { running: false, queued: 0, pendingAsks: 0, unread: 0, broken: true },
                'w-ask': { running: false, queued: 0, pendingAsks: 1, unread: 0, broken: false },
            },
        });
        await mount();
        const cells = [...container.querySelectorAll<HTMLElement>('[data-honey-cell]')];
        expect(cells.map((cell) => cell.dataset['honeyCell'])).toEqual(['running', 'error', 'asking']);
        // 待答格有 ? 角标
        expect(cells[2]!.textContent).toContain('?');
        expect(cells[0]!.textContent).not.toContain('?');
    });

    it('多行丰富（rich）：大头像块 + 环 / 角标同时表达多个 + hover 给全 + 点击开 worker 会话（u86）', async () => {
        mocks.density = 'rich';
        mocks.works = [
            work('w-run', '蜂巢格子', 'open', 'proj:diy', { lastActivityAt: Date.now() - 60_000 }),
            work('w-err', '出错的活'),
            work('w-queued', '排队中'),
            todoWork('w-todo', '没开工'),
        ];
        mocks.bots = { 'b-run': { name: 'bot', color: '#fbbf24' } };
        mocks.list.mockResolvedValue({
            workers: [
                { id: 'wl-run', workId: 'w-run', sessionId: 's-run', status: 'active', workerBotId: 'b-run' },
                { id: 'wl-err', workId: 'w-err', sessionId: 's-err', status: 'active', workerBotId: 'b-err' },
                { id: 'wl-q', workId: 'w-queued', sessionId: 's-q', status: 'released', workerBotId: 'b-q' },
            ],
            activity: {
                'w-run': { running: true, queued: 0, pendingAsks: 0, unread: 0, broken: false },
                // 出错 + 待答 + 排队同时成立：红边为主状态，? 与 沙漏 角标同时显示
                'w-err': { running: false, queued: 1, pendingAsks: 2, unread: 1, broken: true },
                'w-queued': { running: false, queued: 3, pendingAsks: 0, unread: 0, broken: false },
            },
        });
        await mount();

        // rich 蜂窝用 data-honeycomb="rich" 标记（下面那行小格不画）
        expect(container.querySelector('[data-honeycomb="below"]')).toBeNull();
        const grid = container.querySelector<HTMLElement>('[data-honeycomb="rich"]');
        expect(grid).not.toBeNull();
        const cells = [...container.querySelectorAll<HTMLElement>('[data-honey-rich="true"]')];
        expect(cells.map((cell) => [cell.dataset['honeyWork'], cell.dataset['honeyCell']])).toEqual([
            ['w-run', 'running'],
            ['w-err', 'error'],
            ['w-queued', 'paused'],
            ['w-todo', 'unstarted'],
        ]);

        // 头像块：Work 标题前两个字（一个字看不出哪件事）；**不带 bot 颜色**（统一中性 token）—— 2026-12-30 用户
        const runCell = cells[0]!;
        expect(runCell.textContent).toContain('蜂巢');
        expect(runCell.getAttribute('style')).toBeNull();
        // 实心状态圈去掉了（2026-12-30）：状态靠文字色 + 在跑动效；头像外是上下文 window 半圆环
        expect(runCell.className).not.toContain('ring-emerald-500');
        expect(runCell.className).toContain('animate-pulse');
        expect(container.querySelectorAll('[data-context-window-arc]').length).toBeGreaterThan(0);
        // 出错 = 字色破坏色（红），待答 / 排队角标同时表达
        const errCell = cells[1]!;
        expect(errCell.className).toContain('text-destructive');
        expect(errCell.textContent).toContain('?');
        expect(errCell.querySelector('.lucide-hourglass')).not.toBeNull();
        // hover 给全：work 标题 + worker 名 + 状态 + 最后活动
        const title = runCell.getAttribute('title') ?? '';
        expect(title).toContain('蜂巢格子');
        expect(title).toContain('worker worker');
        expect(title).toContain('worker 在跑');
        expect(title).toContain('最后活动');
        expect(errCell.getAttribute('title')).toContain('出错');
        expect(errCell.getAttribute('title')).toContain('待答');
        expect(errCell.getAttribute('title')).toContain('2 个提问');
        expect(errCell.getAttribute('title')).toContain('排队 1');
        expect(errCell.getAttribute('title')).toContain('未读 1');
        // 未开工：虚线描边空块，不可点
        expect(cells[3]!.className).toContain('border-dashed');
        expect(cells[3]!.textContent).toContain('没');

        // 点丰富格 → diy:open-worker（沿用全页面入口）
        const opened: Array<{ sessionId?: string }> = [];
        const onOpen = (event: Event): void => opened.push((event as CustomEvent).detail);
        window.addEventListener('diy:open-worker', onOpen);
        try {
            cells[3]!.click(); // unstarted 不可点
            expect(opened).toHaveLength(0);
            cells[0]!.click();
            expect(opened.map((item) => item.sessionId)).toEqual(['s-run']);
        } finally {
            window.removeEventListener('diy:open-worker', onOpen);
        }
    });

    it('刚派完 worker（租约 active、没在跑）→ paused 不闪（与主 bot running 同口径）', async () => {
        mocks.works = [work('w-assigned', '刚派活')];
        mocks.list.mockResolvedValue({
            workers: [{ id: 'wl-new', workId: 'w-assigned', sessionId: 's-new', status: 'active' }],
            activity: { 'w-assigned': { running: false, queued: 0, pendingAsks: 0, unread: 0, broken: false } },
        });
        await mount();
        const cell = container.querySelector<HTMLElement>('[data-honey-cell]');
        expect(cell?.dataset['honeyCell']).toBe('paused');
        expect(cell?.className).not.toContain('animate-pulse');
        expect(cell?.className).not.toContain('animate-ping');
        expect(cell?.getAttribute('title')).toContain('当前没在跑');
    });

    it('在跑动效与主 bot 同构：读同一份 statusMotion 偏好（spin → wb-status-spin）', async () => {
        const { setStatusMotion } = await import('../src/statusMotion');
        mocks.works = [work('w-run', '在跑')];
        mocks.list.mockResolvedValue({
            workers: [LEASE_ACTIVE],
            activity: { 'w-run': { running: true } },
        });
        try {
            setStatusMotion('breathe');
            await mount();
            const breathe = container.querySelector<HTMLElement>('[data-honey-cell]');
            expect(breathe?.className).toContain('animate-pulse');
            expect(breathe?.className).toContain('wb-status-glow');

            await act(async () => {
                setStatusMotion('spin');
            });
            const spin = container.querySelector<HTMLElement>('[data-honey-cell]');
            expect(spin?.className).toContain('wb-status-spin');
            expect(spin?.className).not.toContain('animate-pulse');

            await act(async () => {
                setStatusMotion('ping');
            });
            const ping = container.querySelector<HTMLElement>('[data-honey-cell]');
            expect(ping?.querySelector('.animate-ping')).not.toBeNull();
        } finally {
            setStatusMotion('breathe');
        }
    });

    it('选中的 worker 会话 → 蜂窝里对应那格标出选中（data-honey-selected），其它格不选', async () => {
        mocks.list.mockResolvedValue({ workers: [LEASE_ACTIVE, LEASE_RELEASED], activity: {} });
        mocks.works = [work('w-run', '在跑'), work('w-pause', '干过'), work('w-todo', '没开工')];
        mocks.selectedChat = { id: 'sess-run', type: 'worker' } as unknown as Chat;
        try {
            await mount();
            const selected = [...container.querySelectorAll('[data-honey-selected="true"]')];
            expect(selected).toHaveLength(1);
            expect(selected[0]?.getAttribute('data-honey-work')).toBe('w-run');
        } finally {
            mocks.selectedChat = undefined;
        }
    });

    it('rich 密度下选中的 worker 头像用标题栏按钮同一套主色选中态（不用 sky 自造一套）', async () => {
        // 2026-12-30 用户：按钮选择全 app 统一（看标题栏 wb-tb-btn.on）—— 主色 20% 底 + 45% 描边 + 底部主色条
        mocks.density = 'rich';
        mocks.list.mockResolvedValue({ workers: [LEASE_ACTIVE], activity: {} });
        mocks.works = [work('w-run', '在跑')];
        mocks.selectedChat = { id: 'sess-run', type: 'worker' } as unknown as Chat;
        try {
            await mount();
            const selected = container.querySelector<HTMLElement>('[data-honey-selected="true"]');
            expect(selected).not.toBeNull();
            expect(selected?.className).toContain('bg-primary/20');
            expect(selected?.className).toContain('border-primary/45');
            expect(selected?.className).toContain('text-primary');
            expect(selected?.className).toContain('after:bg-primary');
            expect(selected?.className).not.toContain('sky');
        } finally {
            mocks.selectedChat = undefined;
        }
    });

    it('#310 u2：导航蜂窝显式标出待验收（橙 ✓ 角标 + hover 文案）', async () => {
        mocks.works = [work('w-308', 'A 股 5 分钟线接入')];
        mocks.boards['w-308'] = [{ status: 'done' }, { status: 'done' }, { status: 'done' }];
        mocks.list.mockResolvedValue({
            workers: [],
            activity: {},
        });
        await mount();
        const cell = container.querySelector<HTMLElement>('[data-honey-work="w-308"]');
        expect(cell?.dataset['honeyCell']).toBe('awaiting');
        expect(cell?.className).toContain('bg-amber-500');
        expect(cell?.querySelector('[data-honey-awaiting-badge]')?.textContent).toBe('✓');
        expect(cell?.getAttribute('title')).toContain('待验收');
    });

    it('#310 u2：rich 密度丰富格也标出待验收 / 待审角标', async () => {
        mocks.density = 'rich';
        mocks.works = [
            work('w-308', '待验收活'),
            work('w-review', '待审活', 'open', 'proj:diy', { reviewState: 'pending' }),
        ];
        mocks.boards['w-308'] = [{ status: 'done' }];
        mocks.boards['w-review'] = [{ status: 'open' }];
        mocks.list.mockResolvedValue({ workers: [], activity: {} });
        await mount();
        const ready = container.querySelector<HTMLElement>('[data-honey-work="w-308"]');
        expect(ready?.dataset['honeyCell']).toBe('awaiting');
        expect(ready?.className).toContain('text-amber-500');
        expect(ready?.querySelector('[data-honey-awaiting-badge]')).not.toBeNull();
        const review = container.querySelector<HTMLElement>('[data-honey-work="w-review"]');
        expect(review?.dataset['honeyCell']).toBe('reviewing');
        expect(review?.querySelector('[data-honey-reviewing-badge]')).not.toBeNull();
        expect(review?.getAttribute('title')).toContain('待审');
    });

    it('5s 轮询留作兜底：没有广播时仍会刷新', async () => {
        vi.useFakeTimers();
        try {
            mocks.list.mockResolvedValue({ workers: [] });
            await act(async () => {
                root.render(projectsSource.render(ctxOf()));
                await Promise.resolve();
            });
            expect(mocks.list).toHaveBeenCalledTimes(1);
            await act(async () => {
                await vi.advanceTimersByTimeAsync(5_000);
            });
            expect(mocks.list).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });
});
