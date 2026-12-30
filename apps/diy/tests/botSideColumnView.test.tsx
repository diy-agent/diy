// @vitest-environment happy-dom
// botSideColumnView.test.tsx —— 项目页左栏「工作」视图的收拢口径（#262）+ 一体化（#267）：
//
// 钉：
//   · 主视图只显示进行中 Work（open 且有 WorkItem），closed Work 收进「历史工作」折叠区（默认收起）；
//   · 不再有独立的「Worker 会话」区块：worker 融进 Work 卡片（每个 Work 至多一条当前/最新租约）；
//   · Work 卡片可展开/收起（默认展开 = 可验收 或 有 active 租约），展开显示 worker / WorkItem / 验收；
//   · 「待我处理」待验收行显示完整标题（不截断），可点开定位到 Work 卡片，可一键去 worker 会话；
//   · 历史工作展开后，closed / 无 WorkItem 旧 Work 及其 worker 会话仍能点到（openLinkedChat）；
//   · 计数反映过滤后的数量。

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    works: [] as Array<Record<string, unknown>>,
    summaries: {} as Record<
        string,
        {
            rows: Array<Record<string, unknown>>;
            leases: Array<Record<string, unknown>>;
            /** Work 级优先级投影（boards.priority） */
            priority?: string;
        }
    >,
    opened: [] as string[],
    conversationSnapshot: { asks: [] as Array<Record<string, unknown>> },
    /** useWorks 的订阅者（模拟 entity-chat 的 useSyncExternalStore store） */
    worksListeners: new Set<() => void>(),
    /** actions.refresh 被调几次（= 重拉 works 投影） */
    refreshCalls: 0,
    /** 测试替身：refresh 时「服务端 → 本地」的更新动作 */
    refreshImpl: async (): Promise<void> => {},
    /** works.events 的回包（key = Work id）；并记录调了几次 */
    eventRows: {} as Record<string, Array<Record<string, unknown>>>,
    eventCalls: [] as string[],
    /** useLedgerChange 注册的回调（测试里手动触发 ledger.changed / ready） */
    ledgerListeners: [] as Array<() => void>,
    acceptImpl: async (): Promise<unknown> => ({}),
}));

/** 模拟 works 投影更新（触发订阅重渲） */
function setWorks(next: Array<Record<string, unknown>>): void {
    mocks.works = next;
    for (const listener of [...mocks.worksListeners]) listener();
}

vi.mock('@diy-agent/entity-chat', async () => {
    const React = await import('react');
    return {
        diy: {
            workItems: {
                list: (id: string) => Promise.resolve({ rows: mocks.summaries[id]?.rows ?? [] }),
                // #263 起左侧栏用批量口：一次取多个 Work 的账本（带 Work 级 priority 投影）
                boards: (ids: string[]) =>
                    Promise.resolve({
                        boards: Object.fromEntries(
                            ids.map((id) => [
                                id,
                                {
                                    rows: mocks.summaries[id]?.rows ?? [],
                                    ...(mocks.summaries[id]?.priority === undefined
                                        ? {}
                                        : { priority: mocks.summaries[id]?.priority }),
                                },
                            ]),
                        ),
                    }),
            },
            worksWorker: {
                // 同时兼容旧单 workId 与 #263 批量口（workId 缺省 = 全部执行者）
                list: ({ workId }: { workId?: string } = {}) =>
                    Promise.resolve({
                        workers:
                            workId === undefined
                                ? Object.values(mocks.summaries).flatMap((summary) => summary.leases)
                                : (mocks.summaries[workId]?.leases ?? []),
                    }),
            },
            works: {
                accept: () => mocks.acceptImpl(),
                reject: () => Promise.resolve({}),
                events: (id: string) => {
                    mocks.eventCalls.push(id);
                    return Promise.resolve({ events: mocks.eventRows[id] ?? [] });
                },
            },
        },
        actions: {
            refresh: () => {
                mocks.refreshCalls += 1;
                return mocks.refreshImpl();
            },
        },
        useLedgerChange: (_chatId: string, onChange: () => void) => {
            const ref = React.useRef(onChange);
            ref.current = onChange;
            React.useEffect(() => {
                const listener = (): void => ref.current();
                mocks.ledgerListeners.push(listener);
                return () => {
                    const index = mocks.ledgerListeners.indexOf(listener);
                    if (index >= 0) mocks.ledgerListeners.splice(index, 1);
                };
            }, []);
        },
        useWorks: () =>
            React.useSyncExternalStore(
                (cb: () => void) => {
                    mocks.worksListeners.add(cb);
                    return () => {
                        mocks.worksListeners.delete(cb);
                    };
                },
                () => mocks.works,
                () => mocks.works,
            ),
        useBots: () => ({}),
        usePendingAskOf: () => 0,
        usePendingAskTitlesOf: () => [],
        useConversationOf: () => ({
            subscribe: () => () => {},
            get: () => mocks.conversationSnapshot,
        }),
        useSelectedChat: () => null,
        openLinkedChat: (sessionId: string) => {
            mocks.opened.push(sessionId);
            return Promise.resolve();
        },
        navigate: () => {},
        addressOf: (page: string, id?: string) => (id === undefined ? `/${page}` : `/${page}/${id}`),
        BotAvatar: () => null,
        PriorityBadge: ({ priority }: { priority: string }) =>
            React.createElement('span', { 'data-priority-badge': priority }, priority),
        chatTitle: (chat: Record<string, unknown>) => String(chat['title'] ?? chat['id'] ?? ''),
        formatAtAbsolute: (at?: number) => (at === undefined ? undefined : `T${String(at)}`),
        formatWorkActivity: () => undefined,
    };
});

vi.mock('@diy-agent/ui-shadcn', async () => {
    const React = await import('react');
    return {
        Button: (props: Record<string, unknown>) =>
            React.createElement('button', { type: 'button', ...props }, props['children'] as never),
        Badge: (props: Record<string, unknown>) => React.createElement('span', props, props['children'] as never),
        Input: () => null,
    };
});

vi.mock('../src/workbench/WorkItemDetailDialog', () => ({
    WorkItemDetailDialog: () => null,
}));

declare global {
    // eslint-disable-next-line no-var
    var IS_REACT_ACT_ENVIRONMENT: boolean;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

function flush(): Promise<void> {
    return act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
}

async function renderColumn(): Promise<void> {
    const { BotSideColumn } = await import('../src/workbench/BotSideColumn');
    const { createElement } = await import('react');
    await act(async () => {
        root.render(
            createElement(BotSideColumn, {
                chat: { id: 'proj:1', type: 'project', title: '项目一' } as never,
            }),
        );
    });
    await flush();
}

function textOf(selector: string): string | undefined {
    return container.querySelector(selector)?.textContent?.replace(/\s+/g, ' ').trim();
}

beforeEach(() => {
    vi.resetModules();
    mocks.opened = [];
    mocks.worksListeners.clear();
    mocks.ledgerListeners = [];
    mocks.refreshCalls = 0;
    mocks.refreshImpl = async () => {};
    mocks.acceptImpl = async () => ({});
    mocks.eventRows = {};
    mocks.eventCalls = [];
    mocks.works = [
        {
            id: 'w-open',
            projectId: 'proj:1',
            status: 'open',
            title: '进行中工作',
            number: 1,
        },
        {
            id: 'w-closed',
            projectId: 'proj:1',
            status: 'closed',
            title: '已完成工作',
            number: 2,
        },
        {
            id: 'w-legacy',
            projectId: 'proj:1',
            status: 'open',
            title: '旧任务',
            number: 3,
        },
    ];
    mocks.summaries = {
        'w-open': {
            rows: [{ id: 'i1', number: 1, workitem: '做事', status: 'open' }],
            leases: [
                {
                    id: 'l-old',
                    workId: 'w-open',
                    sessionId: 'sess-old',
                    status: 'expired',
                    fencingToken: 1,
                    createdAt: 100,
                },
                {
                    id: 'l-active',
                    workId: 'w-open',
                    sessionId: 'sess-active',
                    status: 'active',
                    fencingToken: 2,
                    createdAt: 200,
                },
                {
                    id: 'l-expired-new',
                    workId: 'w-open',
                    sessionId: 'sess-expired-new',
                    status: 'expired',
                    fencingToken: 3,
                    createdAt: 300,
                },
            ],
        },
        'w-closed': {
            rows: [{ id: 'i2', number: 1, workitem: '做完', status: 'closed' }],
            leases: [
                {
                    id: 'l-closed',
                    workId: 'w-closed',
                    sessionId: 'sess-closed',
                    status: 'released',
                    fencingToken: 1,
                    createdAt: 50,
                },
            ],
        },
        'w-legacy': {
            rows: [],
            leases: [
                {
                    id: 'l-legacy',
                    workId: 'w-legacy',
                    sessionId: 'sess-legacy',
                    status: 'released',
                    fencingToken: 1,
                    createdAt: 20,
                },
            ],
        },
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => {
        root.unmount();
    });
    container.remove();
});

describe('BotSideColumn 工作视图收拢（#262）', () => {
    it('主视图只列进行中 Work，worker 融进 Work 卡片（active 优先），closed 不摊出来', async () => {
        await renderColumn();

        expect(container.textContent).toContain('Works (1)');
        expect(container.querySelector('[data-work-card="w-open"]')).not.toBeNull();
        expect(container.querySelector('[data-work-card="w-closed"]')).toBeNull();

        // 没有独立的「Worker 会话」区块（#267 一体化）
        expect(container.textContent).not.toContain('Worker 会话 (');
        // worker 行在 Work 卡片里：只列当前/最新一条（active 优先）
        expect(container.querySelector('[data-work-card-wrap="w-open"] [data-worker-entry="w-open"]')).not.toBeNull();
        expect(container.querySelectorAll('[data-work-card-wrap="w-open"] [data-worker-entry]')).toHaveLength(1);
        expect(container.querySelector('[data-worker-entry="w-closed"]')).toBeNull();
    });

    it('closed 与无 WorkItem 旧 Work 一起收进「历史工作」，默认收起，展开后 worker 会话仍可点开', async () => {
        await renderColumn();

        const toggle = container.querySelector('[data-history-toggle]') as HTMLButtonElement | null;
        expect(toggle).not.toBeNull();
        expect(toggle?.textContent).toContain('历史工作 (2)');
        expect(container.querySelector('[data-history-work="w-closed"]')).toBeNull();
        expect(container.querySelector('[data-history-work="w-legacy"]')).toBeNull();

        await act(async () => {
            toggle?.click();
        });
        expect(container.querySelector('[data-history-work="w-closed"]')).not.toBeNull();
        expect(container.querySelector('[data-history-work="w-legacy"]')).not.toBeNull();

        const closedWorker = container.querySelector('[data-history-worker="w-closed"]') as HTMLButtonElement | null;
        expect(closedWorker).not.toBeNull();
        await act(async () => {
            closedWorker?.click();
        });
        expect(mocks.opened).toEqual(['sess-closed']);

        const legacyWorker = container.querySelector('[data-history-worker="w-legacy"]') as HTMLButtonElement | null;
        expect(legacyWorker).not.toBeNull();
        await act(async () => {
            legacyWorker?.click();
        });
        expect(mocks.opened).toEqual(['sess-closed', 'sess-legacy']);
    });

    it('进行中 Work 没有 active 租约时取最新一条（fencingToken 最大），默认收起，展开后可见', async () => {
        mocks.summaries['w-open']!.leases = [
            { id: 'l-a', workId: 'w-open', sessionId: 's-a', status: 'released', fencingToken: 1, createdAt: 100 },
            { id: 'l-b', workId: 'w-open', sessionId: 's-b', status: 'expired', fencingToken: 4, createdAt: 200 },
            { id: 'l-c', workId: 'w-open', sessionId: 's-c', status: 'released', fencingToken: 2, createdAt: 300 },
        ];
        await renderColumn();

        // 无 active 租约且不可验收 → 默认收起，worker 行不可见
        const wrap = container.querySelector('[data-work-card-wrap="w-open"]');
        expect(wrap?.getAttribute('data-work-expanded')).toBe('false');
        expect(container.querySelector('[data-worker-entry="w-open"]')).toBeNull();

        const header = container.querySelector('[data-work-card="w-open"]') as HTMLButtonElement | null;
        await act(async () => {
            header?.click();
        });
        expect(wrap?.getAttribute('data-work-expanded')).toBe('true');
        expect(textOf('[data-worker-entry="w-open"]')).toBeDefined();
        expect(container.querySelectorAll('[data-work-card-wrap="w-open"] [data-worker-entry]')).toHaveLength(1);
        // 选中的是最新一条（fencingToken 最大的 l-b → sess-b）
        const latest = container.querySelector('[data-worker-entry="w-open"]') as HTMLButtonElement | null;
        await act(async () => {
            latest?.click();
        });
        expect(mocks.opened).toContain('s-b');
    });
});

describe('BotSideColumn Work/Worker 一体化（#267）', () => {
    it('Work 卡片点卡片头可展开/收起，收起时只露摘要行', async () => {
        await renderColumn();

        // w-open 有 active 租约 → 默认展开
        const wrap = container.querySelector('[data-work-card-wrap="w-open"]')!;
        expect(wrap.getAttribute('data-work-expanded')).toBe('true');
        expect(container.querySelector('[data-work-items="w-open"]')).not.toBeNull();

        const header = container.querySelector('[data-work-card="w-open"]') as HTMLButtonElement;
        await act(async () => {
            header.click();
        });
        expect(wrap.getAttribute('data-work-expanded')).toBe('false');
        expect(container.querySelector('[data-work-items="w-open"]')).toBeNull();
        // 摘要行仍在
        expect(textOf('[data-work-card="w-open"]')).toContain('进行中工作');
        expect(textOf('[data-work-card="w-open"]')).toContain('0/1 条 WorkItem');

        await act(async () => {
            header.click();
        });
        expect(wrap.getAttribute('data-work-expanded')).toBe('true');
        expect(container.querySelector('[data-work-items="w-open"]')).not.toBeNull();
    });

    it('待验收行显示完整标题（不截断），可点开定位 Work 卡片，并可一键去 worker 会话', async () => {
        const longTitle = 'bug：验收不通过 —— 旧 pending 委派挡住 Work 验收的问题需要修掉';
        mocks.works.push({
            id: 'w-ready',
            projectId: 'proj:1',
            status: 'open',
            title: longTitle,
            number: 9,
        });
        mocks.summaries['w-ready'] = {
            rows: [{ id: 'r1', number: 1, workitem: '修完', status: 'done' }],
            leases: [
                {
                    id: 'l-ready',
                    workId: 'w-ready',
                    sessionId: 'sess-ready',
                    status: 'released',
                    fencingToken: 1,
                    createdAt: 400,
                },
            ],
        };
        await renderColumn();

        // 待验收行完整标题（没有 shortText 的省略号截断）
        const openBtn = container.querySelector('[data-todo-work-open="w-ready"]') as HTMLButtonElement | null;
        expect(openBtn).not.toBeNull();
        const todoText = textOf('[data-todo-work="w-ready"]') ?? '';
        expect(todoText).toContain(longTitle);
        expect(todoText).not.toContain('…');
        expect(todoText).toContain('#9');

        // 可验收 → 默认展开的 Work 卡片
        const wrap = container.querySelector('[data-work-card-wrap="w-ready"]')!;
        expect(wrap.getAttribute('data-work-expanded')).toBe('true');

        // 先收起，再点待验收条目 → 展开并高亮
        const header = container.querySelector('[data-work-card="w-ready"]') as HTMLButtonElement;
        await act(async () => {
            header.click();
        });
        expect(wrap.getAttribute('data-work-expanded')).toBe('false');

        await act(async () => {
            openBtn?.click();
        });
        expect(wrap.getAttribute('data-work-expanded')).toBe('true');
        expect(wrap.className).toContain('ring-sky-400');

        // 一键去 worker 会话
        const workerBtn = container.querySelector('[data-todo-worker="w-ready"]') as HTMLButtonElement | null;
        expect(workerBtn).not.toBeNull();
        await act(async () => {
            workerBtn?.click();
        });
        expect(mocks.opened).toEqual(['sess-ready']);
    });
});

describe('验收后不刷新页面就更新（2026-12-30 回归）', () => {
    beforeEach(() => {
        // w-open 的条目全 done → 出现在待验收，也可验收
        mocks.summaries['w-open']!.rows = [{ id: 'i1', number: 1, workitem: '做事', status: 'done' }];
        // 服务端验收成功 = Work 归档；refresh 把最新的 works 投影换进本地 store
        mocks.refreshImpl = async () => {
            setWorks(mocks.works.map((work) => (work['id'] === 'w-open' ? { ...work, status: 'closed' } : work)));
        };
    });

    it('点「验收」→ 不等 30s 轮询 / 不刷新页面，Work 立刻从待验收与进行中消失', async () => {
        await renderColumn();
        expect(container.querySelector('[data-todo-work="w-open"]')).not.toBeNull();
        expect(container.querySelector('[data-work-card="w-open"]')).not.toBeNull();

        const acceptBtn = container.querySelector('[data-todo-accept]') as HTMLButtonElement | null;
        expect(acceptBtn).not.toBeNull();
        await act(async () => {
            acceptBtn?.click();
        });
        await flush();

        // 验收成功后本端立刻重拉 works 投影（不是等 30s 一轮的 chat.list）
        expect(mocks.refreshCalls).toBeGreaterThanOrEqual(1);
        expect(container.querySelector('[data-todo-work="w-open"]')).toBeNull();
        expect(container.querySelector('[data-work-card="w-open"]')).toBeNull();
        expect(container.textContent).not.toContain('待验收：');
        expect(container.textContent).toContain('待我处理 (0)');
    });

    it('服务端广播 ledger.changed（自动验收 / 别的页面验收）→ 收流后重拉 works，页面立即变', async () => {
        await renderColumn();
        expect(container.querySelector('[data-work-card="w-open"]')).not.toBeNull();
        expect(mocks.ledgerListeners.length).toBeGreaterThan(0);

        await act(async () => {
            for (const listener of [...mocks.ledgerListeners]) listener();
        });
        await flush();

        expect(mocks.refreshCalls).toBeGreaterThanOrEqual(1);
        expect(container.querySelector('[data-work-card="w-open"]')).toBeNull();
        expect(container.querySelector('[data-todo-work="w-open"]')).toBeNull();
    });
});

describe('BotSideColumn Work 新模型数据（Work #281）', () => {
    it('Work 卡片头显示 reviewState 徽标（六档文案 + data-work-review-state）', async () => {
        mocks.works = [
            {
                id: 'w-pending',
                projectId: 'proj:1',
                status: 'open',
                title: '待审活',
                number: 1,
                reviewState: 'pending',
            },
            {
                id: 'w-merged',
                projectId: 'proj:1',
                status: 'open',
                title: '已合入活',
                number: 2,
                reviewState: 'merged',
            },
            {
                id: 'w-rejected',
                projectId: 'proj:1',
                status: 'open',
                title: '打回活',
                number: 3,
                reviewState: 'rejected',
            },
            { id: 'w-none', projectId: 'proj:1', status: 'open', title: '没审过', number: 4 },
        ];
        for (const id of ['w-pending', 'w-merged', 'w-rejected', 'w-none']) {
            mocks.summaries[id] = { rows: [{ id: `${id}-i1`, number: 1, workitem: '做', status: 'open' }], leases: [] };
        }
        await renderColumn();

        expect(
            container.querySelector('[data-work-card-wrap="w-pending"] [data-work-review-state="pending"]')
                ?.textContent,
        ).toBe('待审');
        expect(
            container.querySelector('[data-work-card-wrap="w-merged"] [data-work-review-state="merged"]')?.textContent,
        ).toBe('已合入');
        expect(
            container.querySelector('[data-work-card-wrap="w-rejected"] [data-work-review-state="rejected"]')
                ?.textContent,
        ).toBe('已打回');
        expect(
            container.querySelector('[data-work-card-wrap="w-none"] [data-work-review-state="not_requested"]')
                ?.textContent,
        ).toBe('未请审');
    });

    it('执行者信息：状态 / fencing token / 心跳 / 过期时刻，可点开 worker 会话', async () => {
        mocks.works = [
            {
                id: 'w-exec',
                projectId: 'proj:1',
                status: 'open',
                title: '带执行者的 Work',
                number: 7,
                workerBotId: 'bot-w',
                workerSessionId: 'sess-exec',
                fencingToken: 3,
                workerStatus: 'active',
                workerHeartbeatAt: 1000,
                workerExpiresAt: 2000,
                reviewState: 'pending',
            },
        ];
        // 新模型：执行者挂在 Work 行上（worksWorker.list 可以什么也不回）
        mocks.summaries['w-exec'] = {
            rows: [{ id: 'e1', number: 1, workitem: '做', status: 'open' }],
            leases: [],
        };
        await renderColumn();

        const row = container.querySelector('[data-work-card-wrap="w-exec"] [data-work-executor="w-exec"]');
        expect(row).not.toBeNull();
        expect(row?.getAttribute('data-work-executor-status')).toBe('active');
        expect(row?.textContent).toContain('执行者 · 运行中');
        expect(row?.textContent).toContain('fencing #3');
        expect(textOf('[data-work-card-wrap="w-exec"] [data-work-executor-heartbeat="w-exec"]')).toBe('心跳 T1000');
        expect(textOf('[data-work-card-wrap="w-exec"] [data-work-executor-expires="w-exec"]')).toBe('过期 T2000');

        await act(async () => {
            (row as HTMLButtonElement).click();
        });
        expect(mocks.opened).toEqual(['sess-exec']);
    });

    it('work_events：默认不拉，点「事件」才拉 works.events，每条显示时间 / kind / actor / attempt / data 摘要', async () => {
        mocks.eventRows['w-open'] = [
            {
                seq: 1,
                eventId: 'e1',
                workId: 'w-open',
                kind: 'worker_assigned',
                actor: 'bot-dir',
                attempt: 1,
                workitemId: null,
                replyTo: null,
                artifactVersion: null,
                at: 1700,
                data: { sessionId: 'sess-active' },
            },
            {
                seq: 2,
                eventId: 'e2',
                workId: 'w-open',
                kind: 'review-request',
                actor: 'bot-dir',
                attempt: 2,
                workitemId: null,
                replyTo: null,
                artifactVersion: null,
                at: 1800,
                data: null,
            },
        ];
        await renderColumn();
        // 默认收起：不拉 RPC
        expect(mocks.eventCalls).toEqual([]);
        expect(container.querySelector('[data-work-event]')).toBeNull();

        const toggle = container.querySelector(
            '[data-work-card-wrap="w-open"] [data-work-events-toggle="w-open"]',
        ) as HTMLButtonElement | null;
        expect(toggle).not.toBeNull();
        await act(async () => {
            toggle?.click();
        });
        await flush();

        expect(mocks.eventCalls).toEqual(['w-open']);
        const rows = [...container.querySelectorAll('[data-work-card-wrap="w-open"] [data-work-event]')];
        expect(rows).toHaveLength(2);
        expect(rows[0]?.getAttribute('data-work-event-kind')).toBe('worker_assigned');
        expect(rows[0]?.textContent).toContain('T1700');
        expect(rows[0]?.textContent).toContain('worker_assigned');
        expect(rows[0]?.textContent).toContain('bot-dir');
        expect(rows[0]?.textContent).toContain('#1');
        expect(rows[0]?.textContent).toContain('sess-active');
        expect(rows[1]?.textContent).toContain('review-request');
        expect(rows[1]?.textContent).toContain('#2');
        // 展开后事件数写进标题
        expect(textOf('[data-work-card-wrap="w-open"] [data-work-events-toggle="w-open"]')).toContain('事件 (2)');
    });
});

describe('BotSideColumn 优先级（#278）', () => {
    it('Works 按 Work 级优先级排序（P0 → P2 → 未设）；卡片头带 Work 级徽章', async () => {
        mocks.works.push(
            { id: 'w-p2', projectId: 'proj:1', status: 'open', title: '中优先', number: 5 },
            { id: 'w-p0', projectId: 'proj:1', status: 'open', title: '最优先', number: 4 },
        );
        mocks.summaries['w-p2'] = {
            rows: [{ id: 'p2-1', number: 1, workitem: '中', status: 'open', priority: 'P2' }],
            leases: [],
            priority: 'P2',
        };
        mocks.summaries['w-p0'] = {
            rows: [{ id: 'p0-1', number: 1, workitem: '急', status: 'open', priority: 'P0' }],
            leases: [],
            priority: 'P0',
        };
        await renderColumn();

        const cards = [...container.querySelectorAll('[data-work-card-wrap]')].map((el) =>
            el.getAttribute('data-work-card-wrap'),
        );
        // P0 → P2 → 未设（w-open）；同优先级保持原序
        expect(cards).toEqual(['w-p0', 'w-p2', 'w-open']);
        expect(container.querySelector('[data-work-card-wrap="w-p0"] [data-priority-badge="P0"]')).not.toBeNull();
        expect(container.querySelector('[data-work-card-wrap="w-p2"] [data-priority-badge="P2"]')).not.toBeNull();
        expect(container.querySelector('[data-work-card-wrap="w-open"] [data-priority-badge]')).toBeNull();
    });
});
