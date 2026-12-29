// @vitest-environment happy-dom
// honeycomb.test.tsx —— 侧栏蜂窝四态 + 只画 open（u83）+ 租约广播订阅（u84）。
//
// 判据：
//   · 一格 = 一个**未归档** Work；closed 不占格子；
//   · unstarted（空框，没有任何租约记录）/ paused（淡实心，有租约历史或 worker session）/
//     run（亮绿闪，active 租约，可点开 worker 会话，沿用 lease.clickable 逻辑）；
//   · 收到项目房 `lease.changed` / 重连 `ready` 立即重拉 workerLeases.list；别的 kind 不重拉；
//   · 5s 轮询降为兜底（没有广播时仍会刷）。
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Chat } from '../src/model';
import type { NavContext } from '../src/nav';

const mocks = vi.hoisted(() => ({
    watch: vi.fn(),
    list: vi.fn(),
    chats: [] as Chat[],
    works: [] as Chat[],
}));

vi.mock('../src/store', () => ({
    diy: {
        watch: mocks.watch,
        workerLeases: { list: mocks.list },
    },
    useChats: () => mocks.chats,
    useWorks: () => mocks.works,
}));
vi.mock('../src/components/ChatRow', () => ({ ChatRow: () => null }));
vi.mock('../src/nav/honeyDensity', () => ({ useHoneyDensity: () => 'two-line' }));

const { cellsOf, projectsSource } = await import('../src/nav/projects');

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function work(id: string, title: string, status = 'open', projectId = 'proj:diy'): Chat {
    return { id, type: 'task', title, projectId, status } as unknown as Chat;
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
            onCreateTask: () => undefined,
            onRequestDelete: () => undefined,
            onExpandSidebar: () => undefined,
        },
    };
}

const LEASE_ACTIVE = { id: 'wl-1', workId: 'w-run', sessionId: 'sess-run', status: 'active', workerBotId: 'b1' };
const LEASE_RELEASED = { id: 'wl-2', workId: 'w-paused', sessionId: 'sess-paused', status: 'released', workerBotId: 'b2' };

describe('cellsOf：四态 + 只画 open（u83）', () => {
    it('closed 的 Work 不再占格子（历史区已有入口）', () => {
        const cells = cellsOf('proj:diy', [work('w-open', '未归档'), work('w-closed', '已归档', 'closed')], []);
        expect(cells.map((cell) => cell.workId)).toEqual(['w-open']);
        expect(cells.every((cell) => cell.state !== 'done')).toBe(true);
    });

    it('四态：空框 unstarted / 淡实心 paused / 亮绿闪 run（可点 = active + sessionId）', () => {
        const works = [
            work('w-todo', '没派过活'),
            work('w-paused', '干过又停了'),
            work('w-run', '现在在跑'),
            work('w-other', '别的项目的', 'open', 'proj:other'),
        ];
        const leases = [
            LEASE_RELEASED,
            LEASE_ACTIVE,
            { id: 'wl-x', workId: 'w-other', sessionId: 'sess-x', status: 'active' },
        ];
        const cells = cellsOf('proj:diy', works, leases);
        // 只包含本项目的 Work（w-other 不属于 proj:diy）
        expect(cells.map((cell) => cell.workId)).toEqual(['w-todo', 'w-paused', 'w-run']);
        const byId = new Map(cells.map((cell) => [cell.workId, cell]));
        expect(byId.get('w-todo')).toMatchObject({ state: 'unstarted', clickable: false });
        expect(byId.get('w-paused')).toMatchObject({ state: 'paused', clickable: false });
        expect(byId.get('w-run')).toMatchObject({ state: 'run', clickable: true });
        expect(byId.get('w-todo')!.label).toContain('未开工');
        expect(byId.get('w-paused')!.label).toContain('当前停工');
        expect(byId.get('w-run')!.label).toContain('worker 在跑');
        expect(byId.get('w-run')!.lease).toEqual(LEASE_ACTIVE);
    });

    it('active 租约没有 sessionId：仍在跑但不可点', () => {
        const cells = cellsOf(
            'proj:diy',
            [work('w-run', '在跑没 session')],
            [{ id: 'wl-1', workId: 'w-run', status: 'active' }],
        );
        expect(cells[0]).toMatchObject({ state: 'run', clickable: false });
        expect(cells[0]!.label).toContain('不可点');
    });

    it('过期 / 回收的租约也算「已开工」（有租约历史 → paused）', () => {
        const cells = cellsOf(
            'proj:diy',
            [work('w-expired', '过期过'), work('w-revoked', '被回收过')],
            [
                { id: 'wl-a', workId: 'w-expired', sessionId: 's-a', status: 'expired' },
                { id: 'wl-b', workId: 'w-revoked', sessionId: 's-b', status: 'revoked' },
            ],
        );
        expect(cells.map((cell) => cell.state)).toEqual(['paused', 'paused']);
    });
});

describe('ProjectsBlock 蜂窝：订阅 lease.changed 即时刷新（u84）', () => {
    let container: HTMLDivElement;
    let root: Root;
    let listeners: Map<string, (event: { kind: string }) => void>;
    let unsubs: Array<ReturnType<typeof vi.fn>>;

    beforeEach(() => {
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
        listeners = new Map();
        unsubs = [];
        mocks.watch.mockReset();
        mocks.list.mockReset();
        mocks.chats = [project('proj:diy', 'diy')];
        mocks.works = [work('w-run', '在跑'), work('w-todo', '没开工'), work('w-closed', '归档了', 'closed')];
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

    it('挂载拉一次并画四态（只画 open）；lease.changed / ready 重拉；别的 kind 不重拉', async () => {
        mocks.list.mockResolvedValue({ leases: [LEASE_ACTIVE, LEASE_RELEASED] });
        await mount();
        expect(mocks.list).toHaveBeenCalledTimes(1);
        expect(mocks.watch).toHaveBeenCalledWith('proj:diy', expect.any(Function));

        const cells = [...container.querySelectorAll<HTMLElement>('[data-honey-cell]')];
        // 只画两条 open Work（closed 不占格子）
        expect(cells.map((cell) => [cell.dataset['honeyWork'], cell.dataset['honeyCell']])).toEqual([
            ['w-run', 'run'],
            ['w-todo', 'unstarted'],
        ]);
        // 有租约历史的 w-paused 不在 works 里，这里验的是 hover 文案把四态说清楚
        const comb = container.querySelector<HTMLElement>('[data-honeycomb="below"]');
        expect(comb?.getAttribute('title')).toContain('亮绿闪');
        expect(comb?.getAttribute('title')).toContain('淡实心');
        expect(comb?.getAttribute('title')).toContain('空框');
        expect(comb?.getAttribute('title')).toContain('已归档的不占格子');

        const listener = listeners.get('proj:diy')!;
        await act(async () => listener({ kind: 'item' }));
        expect(mocks.list).toHaveBeenCalledTimes(1);

        await act(async () => listener({ kind: 'lease.changed' }));
        expect(mocks.list).toHaveBeenCalledTimes(2);

        await act(async () => listener({ kind: 'ready' }));
        expect(mocks.list).toHaveBeenCalledTimes(3);

        act(() => root.unmount());
        expect(unsubs).toHaveLength(1);
        expect(unsubs[0]).toHaveBeenCalledTimes(1);
    });

    it('paused 格画出来了（有租约历史），且只有 run 格可点开 worker 会话', async () => {
        mocks.works = [work('w-run', '在跑'), work('w-paused', '停工'), work('w-todo', '没开工')];
        mocks.list.mockResolvedValue({ leases: [LEASE_ACTIVE, LEASE_RELEASED] });
        await mount();
        const cells = [...container.querySelectorAll<HTMLElement>('[data-honey-cell]')];
        expect(cells.map((cell) => cell.dataset['honeyCell'])).toEqual(['run', 'paused', 'unstarted']);

        const opened: Array<unknown> = [];
        const onOpen = (event: Event): void => opened.push((event as CustomEvent).detail);
        window.addEventListener('diy:open-worker', onOpen);
        try {
            cells[1]!.click(); // paused：不可点
            expect(opened).toHaveLength(0);
            cells[0]!.click(); // run：点开 worker 会话
            expect(opened).toEqual([LEASE_ACTIVE]);
        } finally {
            window.removeEventListener('diy:open-worker', onOpen);
        }
    });

    it('5s 轮询留作兜底：没有广播时仍会刷新', async () => {
        vi.useFakeTimers();
        try {
            mocks.list.mockResolvedValue({ leases: [] });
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
