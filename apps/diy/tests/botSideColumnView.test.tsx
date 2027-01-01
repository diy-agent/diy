// @vitest-environment happy-dom
// botSideColumnView.test.tsx —— 项目页左栏「工作」视图的收拢口径（#262）+ 一体化（#267）：
//
// 钉：
//   · 主视图只显示进行中 Work（open 且有 WorkItem），closed Work 收进「历史工作」折叠区（默认收起）；
//   · 不再有独立的「Worker 会话」区块：worker 融进 Work 卡片（每个 Work 至多一条当前/最新租约）；
//   · Work 卡片可展开/收起（默认展开 = 可验收 或 有 active 租约），展开显示 worker / WorkItem / 验收；
//   · 待验收（WorkItem 全 done/closed 的 open Work）= 工作卡的状态：排 Works 最上面 + amber 令牌高亮 +
//     默认展开（2026-12-30 用户：单独的「待我处理」区块去掉）；卡内仍可验收 / 打回 / 点 worker；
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
    selectedChat: null as Record<string, unknown> | null,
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
    /** worksWorker.list 的入参记录（检查 activity 只问 open Work） */
    workerListCalls: [] as Array<{ workId?: string; workIds?: string[]; activity?: boolean }>,
}));

/** 模拟 works 投影更新（触发订阅重渲） */
function setWorks(next: Array<Record<string, unknown>>): void {
    mocks.works = next;
    for (const listener of [...mocks.worksListeners]) listener();
}

vi.mock('@diy-agent/entity-chat', async () => {
    const React = await import('react');
    // 主状态 / 评审态口径（纯函数真源，避免测试里再抄一套）
    const actual = await vi.importActual<Record<string, unknown>>('@diy-agent/entity-chat');
    const workState = Object.fromEntries(
        Object.entries(actual).filter(([key]) =>
            [
                'botTagsOf',
                'botVisualStateOf',
                'WORK_TAG_LABEL',
                'WORK_TAG_TONE',
                'WORK_REVIEW_STATE_LABEL',
                'WORK_REVIEW_STATE_TONE',
                'workFactsOf',
                'workIntentOf',
                'workItemsAwaitingAccept',
                'workReviewStateOf',
                'workTagsOf',
            ].includes(key),
        ),
    );
    return {
        ...workState,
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
                // 同时兼容旧单 workId 与 #263 批量口（workId/workIds 缺省 = 全部执行者）
                list: (input: { workId?: string; workIds?: string[]; activity?: boolean } = {}) => {
                    mocks.workerListCalls.push(input);
                    const ids = input.workId !== undefined ? [input.workId] : input.workIds;
                    const workers =
                        ids === undefined
                            ? Object.values(mocks.summaries).flatMap((summary) => summary.leases)
                            : ids.flatMap((id) => mocks.summaries[id]?.leases ?? []);
                    return Promise.resolve({ workers, activity: {} });
                },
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
            refreshSessions: () => undefined,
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
        useSelectedChat: () => mocks.selectedChat,
        openLinkedChat: (sessionId: string) => {
            mocks.opened.push(sessionId);
            return Promise.resolve();
        },
        navigate: () => {},
        addressOf: (page: string, id?: string) => (id === undefined ? `/${page}` : `/${page}/${id}`),
        BotAvatar: () => null,
        BotStatusGlyph: () => null,
        cacheChipViewOf: () => undefined,
        contextWindowOf: () => undefined,
        useProviders: () => [],
        useSessionCacheOf: () => undefined,
        useSessionInfoOf: () => undefined,
        useSessionModelOf: () => '',
        useRunningOf: () => 0,
        useBrokenOf: () => 0,
        useStatusMotion: () => 'breathe',
        BOT_STATE_RING: {
            error: 'ring-2 ring-destructive',
            asking: 'ring-2 ring-sky-500',
            running: 'ring-2 ring-emerald-500',
            paused: 'ring-1 ring-foreground/20',
            unstarted: '',
        },
        BOT_STATE_DASHED_RING: 'border border-dashed border-muted-foreground/70',
        botStateMotionClass: () => '',
        botStatePings: () => false,
        ContextWindowArc: () => null,
        useSessionWindowRatio: () => ({ ratio: undefined, tokens: undefined, windowTokens: undefined }),
        windowRatioTitleOf: () => '',
        PriorityBadge: ({ priority }: { priority: string }) =>
            React.createElement('span', { 'data-priority-badge': priority }, priority),
        MenuButton: ({
            title,
            items,
        }: {
            title?: string;
            items?: Array<{ key: string; label: string; onClick: () => void }>;
        }) =>
            React.createElement(
                'button',
                {
                    type: 'button',
                    'data-more-menu': title ?? '更多',
                    onClick: () => items?.[0]?.onClick(),
                },
                items?.map((item) => item.label).join(' ') ?? '⋮',
            ),
        Modal: () => null,
        CodePane: () => null,
        toYamlDisplay: (value: unknown) => JSON.stringify(value),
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
    mocks.selectedChat = null;
    mocks.worksListeners.clear();
    mocks.ledgerListeners = [];
    mocks.refreshCalls = 0;
    mocks.refreshImpl = async () => {};
    mocks.acceptImpl = async () => ({});
    mocks.eventRows = {};
    mocks.eventCalls = [];
    mocks.workerListCalls = [];
    mocks.works = [
        {
            id: 'w-open',
            projectId: 'proj:1',
            status: 'open',
            title: '进行中工作',
            number: 1,
            ownerBotId: 'bot-owner',
            workerBotId: 'bot-w',
            fencingToken: 2,
            executorBotId: 'bot-w',
            executorKind: 'worker',
            reviewState: 'pending',
        },
        {
            id: 'w-closed',
            projectId: 'proj:1',
            status: 'closed',
            title: '已完成工作',
            number: 2,
            ownerBotId: 'bot-owner',
            workerBotId: 'bot-closed',
            fencingToken: 1,
            executorBotId: 'bot-closed',
            executorKind: 'worker',
            reviewState: 'merged',
        },
        {
            id: 'w-legacy',
            projectId: 'proj:1',
            status: 'open',
            title: '旧任务',
            number: 3,
            ownerBotId: 'bot-owner',
            workerBotId: 'bot-legacy',
            fencingToken: 1,
            executorBotId: 'bot-legacy',
            executorKind: 'worker',
            reviewState: 'not_requested',
        },
    ];
    // 执行者行（works.worker.list）是真源：worker_session_id 列已删（2026-12-31），session 由 bot 反查后随 lease 下发
    mocks.summaries = {
        'w-open': {
            rows: [{ id: 'i1', number: 1, workitem: '做事', status: 'open' }],
            leases: [
                {
                    workId: 'w-open',
                    botId: 'bot-w',
                    workerBotId: 'bot-w',
                    sessionId: 'sess-active',
                    fencingToken: 2,
                    kind: 'worker',
                    reviewState: 'pending',
                },
            ],
        },
        'w-closed': {
            rows: [{ id: 'i2', number: 1, workitem: '做完', status: 'closed' }],
            leases: [
                {
                    workId: 'w-closed',
                    botId: 'bot-closed',
                    workerBotId: 'bot-closed',
                    sessionId: 'sess-closed',
                    fencingToken: 1,
                    kind: 'worker',
                    reviewState: 'merged',
                },
            ],
        },
        'w-legacy': {
            rows: [],
            leases: [
                {
                    workId: 'w-legacy',
                    botId: 'bot-legacy',
                    workerBotId: 'bot-legacy',
                    sessionId: 'sess-legacy',
                    fencingToken: 1,
                    kind: 'worker',
                    reviewState: 'not_requested',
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
    it('activity 只对 open Work 请求：closed 历史 Work 不拉 worker 活动（#309 扇出根因）', async () => {
        await renderColumn();
        const activityCalls = mocks.workerListCalls.filter((call) => call.activity === true);
        expect(activityCalls).toHaveLength(1);
        // 进行中（open）的 w-open / w-legacy 要活动；已归档的 w-closed 不要
        expect(activityCalls[0]?.workIds?.slice().sort()).toEqual(['w-legacy', 'w-open']);
        // 执行者行仍要全部（历史卡片也要能点开 worker 会话）
        expect(mocks.workerListCalls.flatMap((call) => call.workIds ?? [])).toContain('w-closed');
    });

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

        // 历史工作用同款 Work 卡片（2026-12-30）：worker 卡片仍是卡片最上面那张 BotCard
        const closedWorker = container.querySelector(
            '[data-history-work="w-closed"] [data-work-worker="w-closed"]',
        ) as HTMLButtonElement | null;
        expect(closedWorker).not.toBeNull();
        await act(async () => {
            closedWorker?.click();
        });
        expect(mocks.opened).toEqual(['sess-closed']);

        const legacyWorker = container.querySelector(
            '[data-history-work="w-legacy"] [data-work-worker="w-legacy"]',
        ) as HTMLButtonElement | null;
        expect(legacyWorker).not.toBeNull();
        await act(async () => {
            legacyWorker?.click();
        });
        expect(mocks.opened).toEqual(['sess-closed', 'sess-legacy']);
        // 历史卡片与进行中同一套：卡片头 / WorkItem 列表
        expect(container.querySelector('[data-history-work="w-closed"] [data-work-card="w-closed"]')).not.toBeNull();
        expect(textOf('[data-history-work="w-closed"]')).toContain('已完成工作');
        // 主状态按统一派生显示（不再裸显 open / closed）
        expect(textOf('[data-history-work="w-closed"]')).toContain('已归档');
    });

    it('历史工作分页：默认只渲染 100 条，点「加载更多」再加 100 条', async () => {
        const many: Array<Record<string, unknown>> = [];
        const summaries: Record<string, { rows: Array<Record<string, unknown>>; leases: Array<Record<string, unknown>> }> =
            {};
        for (let i = 0; i < 105; i += 1) {
            const id = `w-h-${i}`;
            many.push({ id, projectId: 'proj:1', status: 'closed', title: `历史 ${i}`, number: 100 + i });
            summaries[id] = { rows: [{ id: 'i', number: 1, workitem: '做完', status: 'closed' }], leases: [] };
        }
        mocks.works = [...mocks.works, ...many];
        mocks.summaries = { ...mocks.summaries, ...summaries };
        await renderColumn();

        const toggle = container.querySelector('[data-history-toggle]') as HTMLButtonElement | null;
        expect(toggle).not.toBeNull();
        expect(toggle?.textContent).toContain('历史工作 (107)');
        await act(async () => {
            toggle?.click();
        });

        // 默认只渲染 100 条 + 「加载更多」
        expect(container.querySelectorAll('[data-history-work]')).toHaveLength(100);
        const more = container.querySelector('[data-history-more]') as HTMLButtonElement | null;
        expect(more).not.toBeNull();
        expect(more?.textContent).toContain('已显示 100 / 107');
        await act(async () => {
            more?.click();
        });
        expect(container.querySelectorAll('[data-history-work]')).toHaveLength(107);
        expect(container.querySelector('[data-history-more]')).toBeNull();
    });

    it('owner 自做态（没派 worker）：执行者卡显示 owner（data-executor-kind=owner），不依赖 worker_status', async () => {
        mocks.works = [
            {
                id: 'w-owner',
                projectId: 'proj:1',
                status: 'open',
                title: 'owner 自做的工作',
                number: 6,
                ownerBotId: 'bot-owner',
                executorBotId: 'bot-owner',
                executorKind: 'owner',
                reviewState: 'not_requested',
            },
        ];
        mocks.summaries = {
            'w-owner': { rows: [{ id: 'o1', number: 1, workitem: '做', status: 'open' }], leases: [] },
        };
        await renderColumn();

        const wrap = container.querySelector('[data-work-card-wrap="w-owner"]');
        expect(wrap?.getAttribute('data-work-expanded')).toBe('false');
        const entry = container.querySelector('[data-worker-entry="w-owner"]') as HTMLButtonElement | null;
        expect(entry).not.toBeNull();
        expect(entry?.getAttribute('data-executor-kind')).toBe('owner');
        expect(entry?.getAttribute('data-review-state')).toBe('not_requested');
        expect(entry?.getAttribute('title')).toContain('owner 自做');
        expect(entry?.textContent).toContain('#6');
    });
});

describe('BotSideColumn Work/Worker 一体化（#267）', () => {
    it('每张 Work 卡右上角有更多菜单（含「显示源码」）', async () => {
        await renderColumn();
        const menu = container.querySelector('[data-work-more="w-open"]') as HTMLElement | null;
        expect(menu).not.toBeNull();
        expect(menu?.querySelector('[data-more-menu]')?.textContent).toContain('显示源码');
    });

    it('Work 卡片点卡片头可展开/收起，收起时只露摘要行', async () => {
        await renderColumn();

        // w-open 执行者 review_state=pending（在办）→ 默认展开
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

    it('待验收卡排 Works 最上面 + amber 令牌高亮 + 默认展开（无单独「待我处理」区块）', async () => {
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
                    workId: 'w-ready',
                    botId: 'bot-ready',
                    workerBotId: 'bot-ready',
                    sessionId: 'sess-ready',
                    kind: 'worker',
                    fencingToken: 1,
                },
            ],
        };
        await renderColumn();

        // 不再有单独的「待我处理」区块（2026-12-30 用户）
        expect(container.textContent).not.toContain('待我处理');
        expect(container.querySelector('[data-todo-work]')).toBeNull();

        // 待验收卡排在 Works 最上面（只是状态导致的位置变化）
        const cards = [...container.querySelectorAll('[data-work-card-wrap]')].map((el) =>
            el.getAttribute('data-work-card-wrap'),
        );
        expect(cards[0]).toBe('w-ready');

        // 卡片本身普通色（整卡 amber 描边会和选中态撞色），只有「可验收归档」审批区块高亮
        const box = container.querySelector('[data-work-card-box="w-ready"]')!;
        expect(box.getAttribute('data-work-ready')).toBe('true');
        expect(box.className).not.toContain('amber');
        expect(box.className).not.toContain('bg-amber-500');
        expect(textOf('[data-work-card="w-ready"]')).toContain(longTitle);
        expect(textOf('[data-work-card="w-ready"]')).toContain('#9');

        const approval = container.querySelector('[data-work-approval="w-ready"]')!;
        expect(approval.className).toContain('bg-amber-500/10');
        expect(approval.className).toContain('border-amber-500/40');
        expect(textOf('[data-work-approval="w-ready"]')).toContain('可验收归档');

        // 审批区块在 bot panel（worker 行）下方、Work 卡按钮上方（不在可折叠的卡片头按钮里）
        const approvalEl = container.querySelector('[data-work-approval="w-ready"]')!;
        const workerRow = container.querySelector('[data-work-worker-row="w-ready"]')!;
        const cardBtn = container.querySelector('[data-work-card="w-ready"]')!;
        expect(workerRow.compareDocumentPosition(approvalEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(approvalEl.compareDocumentPosition(cardBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        expect(cardBtn.querySelector('[data-work-approval]')).toBeNull();

        // 待验收卡默认展开（不被折叠），验收 / 打回按钮就在高亮区块里
        const wrap = container.querySelector('[data-work-card-wrap="w-ready"]')!;
        expect(wrap.getAttribute('data-work-expanded')).toBe('true');
        expect(container.querySelector('[data-work-card-accept="w-ready"]')).not.toBeNull();
        expect(container.querySelector('[data-work-card-reject="w-ready"]')).not.toBeNull();

        // 折叠卡片后审批区块仍在（不随折叠隐藏）
        const header = container.querySelector('[data-work-card="w-ready"]') as HTMLButtonElement;
        await act(async () => {
            header.click();
        });
        expect(wrap.getAttribute('data-work-expanded')).toBe('false');
        expect(container.querySelector('[data-work-approval="w-ready"]')).not.toBeNull();
        await act(async () => {
            header.click();
        });
        expect(wrap.getAttribute('data-work-expanded')).toBe('true');

        // 卡里的 worker 行仍可点开 worker 会话（#312 u2：点一次 = 展开/折叠 + 打开会话，同一个动作）
        const workerEntry = container.querySelector('[data-worker-entry="w-ready"]') as HTMLButtonElement | null;
        expect(workerEntry).not.toBeNull();
        await act(async () => {
            workerEntry?.click();
        });
        expect(mocks.opened).toEqual(['sess-ready', 'sess-ready', 'sess-ready']);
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

    it('点「验收」→ 不等 30s 轮询 / 不刷新页面，Work 立刻从 Works 消失', async () => {
        await renderColumn();
        expect(container.querySelector('[data-work-card-box="w-open"]')?.getAttribute('data-work-ready')).toBe('true');
        expect(container.querySelector('[data-work-card="w-open"]')).not.toBeNull();

        const acceptBtn = container.querySelector('[data-work-card-accept="w-open"]') as HTMLButtonElement | null;
        expect(acceptBtn).not.toBeNull();
        await act(async () => {
            acceptBtn?.click();
        });
        await flush();

        // 验收成功后本端立刻重拉 works 投影（不是等 30s 一轮的 chat.list）
        expect(mocks.refreshCalls).toBeGreaterThanOrEqual(1);
        expect(container.querySelector('[data-work-card="w-open"]')).toBeNull();
        expect(container.querySelector('[data-work-card-box="w-open"]')).toBeNull();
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

        // 待审（review_state=pending）是独立标签（#347 u1），不再占主状态一档；其余评审态仍用 reviewState 徽标
        expect(
            container.querySelector('[data-work-card-wrap="w-pending"] [data-work-tag="reviewing"]')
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

    it('u1 abandoned 是评审未结论（不是 Work 已放弃）；主状态按生命周期 / WorkItem 派生', async () => {
        mocks.works = [
            {
                id: 'w-195',
                projectId: 'proj:1',
                status: 'closed',
                title: '#195 遗留已收口',
                number: 195,
                reviewState: 'abandoned',
            },
            {
                id: 'w-open-abandoned',
                projectId: 'proj:1',
                status: 'open',
                title: '评审未结论但 Work 还开着',
                number: 196,
                ownerBotId: 'bot-owner',
                executorBotId: 'bot-owner',
                executorKind: 'owner',
                reviewState: 'abandoned',
            },
        ];
        mocks.summaries = {
            'w-195': { rows: [{ id: 'a1', number: 1, workitem: '旧条目', status: 'closed' }], leases: [] },
            'w-open-abandoned': { rows: [{ id: 'a2', number: 1, workitem: '还在做', status: 'open' }], leases: [] },
        };
        await renderColumn();
        // 归档的 #195 在「历史工作」折叠区，先展开
        const historyToggle = container.querySelector('[data-history-toggle]') as HTMLButtonElement | null;
        await act(async () => {
            historyToggle?.click();
        });

        // 归档的 #195：主状态 = 已归档；评审态是次要素「评审未结论」，不再显示成「已放弃」
        const closed = container.querySelector('[data-history-work="w-195"]')!;
        expect(closed).not.toBeNull();
        expect(textOf('[data-history-work="w-195"]')).toContain('已归档');
        expect(textOf('[data-history-work="w-195"]')).toContain('评审未结论');
        expect(textOf('[data-history-work="w-195"]')).not.toContain('已放弃');
        // 评审态不会把 open Work 变成「已归档」（abandoned 不是 Work 生命周期）
        const open = container.querySelector('[data-work-card-wrap="w-open-abandoned"]')!;
        expect(open).not.toBeNull();
        expect(open.querySelector('[data-work-tags]')?.getAttribute('data-work-tags')).toContain('started');
        expect(open.querySelector('[data-work-review-state="abandoned"]')?.textContent).toBe('评审未结论');
        expect(open.textContent).not.toContain('已放弃');
    });

    it('worker 卡片：执行者（kind=worker）+ 派生状态（review_state / activity），可点开 worker 会话；不显示生命周期字段', async () => {
        mocks.works = [
            {
                id: 'w-exec',
                projectId: 'proj:1',
                status: 'open',
                title: '带执行者的 Work',
                number: 7,
                ownerBotId: 'bot-owner',
                workerBotId: 'bot-w',
                fencingToken: 3,
                executorBotId: 'bot-w',
                executorKind: 'worker',
                reviewState: 'pending',
            },
        ];
        // 新模型：执行者行随 worksWorker.list 下来（session 由 bot 反查，2026-12-31）
        mocks.summaries['w-exec'] = {
            rows: [{ id: 'e1', number: 1, workitem: '做', status: 'open' }],
            leases: [
                {
                    workId: 'w-exec',
                    botId: 'bot-w',
                    workerBotId: 'bot-w',
                    sessionId: 'sess-exec',
                    fencingToken: 3,
                    kind: 'worker',
                    reviewState: 'pending',
                },
            ],
        };
        await renderColumn();

        const row = container.querySelector('[data-work-card-wrap="w-exec"] [data-work-worker="w-exec"]');
        expect(row).not.toBeNull();
        expect(row?.getAttribute('data-bot-card')).toBe('worker');
        // worker bot 名字：bots 表里查不到 → 回退 `#<Work number>`
        expect(row?.textContent).toContain('#7');
        expect(row?.getAttribute('data-executor-kind')).toBe('worker');
        expect(row?.getAttribute('data-review-state')).toBe('pending');
        expect(row?.getAttribute('data-executor-activity')).toBeDefined();
        // 旧的执行者生命周期文字块（fencing / 心跳 / 过期）不再显示
        expect(row?.textContent).not.toContain('fencing');
        expect(row?.textContent).not.toContain('心跳');
        expect(row?.textContent).not.toContain('过期');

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
                kind: 'executor_changed',
                actor: 'bot-dir',
                attempt: 1,
                workitemId: null,
                replyTo: null,
                artifactVersion: null,
                at: 1700,
                data: {
                    from: 'bot-owner',
                    to: 'bot-w',
                    fromKind: 'owner',
                    toKind: 'worker',
                    reason: '派 worker',
                },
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
        expect(rows[0]?.getAttribute('data-work-event-kind')).toBe('executor_changed');
        expect(rows[0]?.textContent).toContain('T1700');
        expect(rows[0]?.textContent).toContain('executor_changed');
        expect(rows[0]?.textContent).toContain('bot-dir');
        expect(rows[0]?.textContent).toContain('#1');
        expect(rows[0]?.textContent).toContain('bot-owner → bot-w');
        expect(rows[0]?.textContent).toContain('派 worker');
        expect(rows[1]?.textContent).toContain('review-request');
        expect(rows[1]?.textContent).toContain('#2');
        // 展开后事件数写进标题
        expect(textOf('[data-work-card-wrap="w-open"] [data-work-events-toggle="w-open"]')).toContain('事件 (2)');
    });

    it('work_events 旧 kind 读侧兼容：worker_assigned 仍显示（别名 executor_changed）', async () => {
        mocks.eventRows['w-open'] = [
            {
                seq: 3,
                eventId: 'e-legacy',
                workId: 'w-open',
                kind: 'worker_assigned',
                actor: 'bot-dir',
                attempt: 1,
                workitemId: null,
                replyTo: null,
                artifactVersion: null,
                at: 1900,
                data: { workerBotId: 'bot-old', sessionId: 'sess-old' },
            },
        ];
        await renderColumn();
        const toggle = container.querySelector(
            '[data-work-card-wrap="w-open"] [data-work-events-toggle="w-open"]',
        ) as HTMLButtonElement | null;
        await act(async () => {
            toggle?.click();
        });
        await flush();
        const row = container.querySelector('[data-work-card-wrap="w-open"] [data-work-event="3"]');
        expect(row?.getAttribute('data-work-event-kind')).toBe('worker_assigned');
        expect(row?.textContent).toContain('worker_assigned');
        expect(row?.getAttribute('title') ?? row?.textContent ?? '').toBeDefined();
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

describe('工作视图选中态（2026-12-30：bot 卡 + work 卡 = 一个整体框）', () => {
    it('选中 worker 会话 → 这个 Work 框整体选中（一个框）；worker 行与 work 在同一个框里', async () => {
        mocks.selectedChat = { id: 'sess-active', type: 'worker' };
        await renderColumn();

        const wrap = container.querySelector('[data-work-card-wrap="w-open"]');
        expect(wrap?.getAttribute('data-work-selected')).toBe('true');
        expect(container.querySelectorAll('[data-work-selected="true"]')).toHaveLength(1);
        // bot 卡 + work 卡在一个框里（不是两个框）
        const box = container.querySelector('[data-work-card-box="w-open"]');
        expect(box?.querySelector('[data-work-worker="w-open"]')).not.toBeNull();
        expect(box?.className ?? '').toContain('ring-sky-400');
        // 嵌在框里的 worker 卡自己不再带边框
        expect(container.querySelector('[data-worker-entry="w-open"]')?.className ?? '').not.toContain('border');
        // dir bot 卡片没被选中
        expect(container.querySelector('[data-dir-bot-entry]')?.className ?? '').not.toContain('border-sky-400');
    });

    it('没派 worker 的进行中 Work 也有 bot 卡片（占位 / 未开工）', async () => {
        mocks.works = [
            {
                id: 'w-noworker',
                projectId: 'proj:1',
                status: 'open',
                title: '没派活的 Work',
                number: 8,
                ownerBotId: 'bot-owner',
                executorBotId: 'bot-owner',
                executorKind: 'owner',
            },
        ];
        mocks.summaries = {
            'w-noworker': { rows: [{ id: 'i1', number: 1, workitem: '做', status: 'open' }], leases: [] },
        };
        // 当前在看项目房（主 bot 选中）→ 点占位卡后选中要让给占位的 Work（只能有一个 bot 被选中）
        mocks.selectedChat = { id: 'proj:1', type: 'project' };
        await renderColumn();
        expect(container.querySelector('[data-dir-bot-entry]')?.className ?? '').toContain('border-sky-400');

        const worker = container.querySelector('[data-work-card-box="w-noworker"] [data-work-worker="w-noworker"]');
        expect(worker).not.toBeNull();
        expect(worker?.getAttribute('data-bot-card')).toBe('worker');
        expect(worker?.getAttribute('data-worker-placeholder')).toBe('true');
        expect(worker?.getAttribute('data-executor-kind')).toBe('owner');
        expect(worker?.textContent).toContain('#8');
        // 占位 = 头像虚线环（unstarted）；有 worker 的卡没有虚线环
        expect(worker?.querySelector('[data-bot-avatar-ring="unstarted"]')).not.toBeNull();
        expect(
            container.querySelector('[data-worker-entry="w-exec"] [data-bot-avatar-ring="unstarted"]'),
        ).toBeNull();

        // 点占位卡 → 选中这个 Work 并展开（没有 worker 会话也能选中）
        const wrap = container.querySelector('[data-work-card-wrap="w-noworker"]');
        expect(wrap?.getAttribute('data-work-selected')).toBe('false');
        expect(wrap?.getAttribute('data-work-expanded')).toBe('false');
        await act(async () => {
            (worker as HTMLElement).click();
        });
        expect(wrap?.getAttribute('data-work-selected')).toBe('true');
        expect(wrap?.getAttribute('data-work-expanded')).toBe('true');
        expect(container.querySelectorAll('[data-work-selected="true"]')).toHaveLength(1);
        // 主 bot 卡片失去选中（同一时刻只有一个 bot 选中）
        expect(container.querySelector('[data-dir-bot-entry]')?.className ?? '').not.toContain('border-sky-400');
        // 占位卡整条都是点击区（w-full）
        expect(worker?.className ?? '').toContain('w-full');
    });
});

describe('Work 卡交互简化（2027-01-01 Work #312 u1 / u2）', () => {
    it('u1：标题移到 #编号 / 状态行之下单独一行（data-work-title 在状态行之后）', async () => {
        await renderColumn();
        const card = container.querySelector(`[data-work-card="w-open"]`)!;
        const title = card.querySelector('[data-work-title]')!;
        const state = card.querySelector('[data-work-tags]')!;
        expect(title).not.toBeNull();
        expect(title.textContent).toContain('进行中工作');
        // 标题在状态行之后（单独下一行，不再与 #号 / 状态挤一行）
        expect(state.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
        // #号 + 状态同一行（第一行不含标题）
        expect(state.parentElement?.textContent).not.toContain('进行中工作');
        expect(state.parentElement?.textContent).toContain('#1');
    });

    it('u2：bot 卡与 Work 标题块点击合一 —— 点一次展开/折叠 + 打开 worker 会话', async () => {
        await renderColumn();
        const wrap = container.querySelector('[data-work-card-wrap="w-open"]')!;
        expect(wrap.getAttribute('data-work-expanded')).toBe('true');
        const header = container.querySelector('[data-work-card="w-open"]') as HTMLButtonElement;
        const botCard = container.querySelector('[data-work-worker="w-open"]') as HTMLButtonElement;

        await act(async () => header.click());
        expect(wrap.getAttribute('data-work-expanded')).toBe('false');
        expect(mocks.opened).toEqual(['sess-active']);

        await act(async () => header.click());
        expect(wrap.getAttribute('data-work-expanded')).toBe('true');
        expect(mocks.opened).toEqual(['sess-active', 'sess-active']);

        // bot 卡走同一个动作（不是两个分开的 action）
        await act(async () => botCard.click());
        expect(wrap.getAttribute('data-work-expanded')).toBe('false');
        expect(mocks.opened).toEqual(['sess-active', 'sess-active', 'sess-active']);
    });

    it('u2：没配置 worker（owner 自做）—— 点卡片也打开聊天窗：占位禁用窗，并说明原因', async () => {
        mocks.works = [
            {
                id: 'w-noworker',
                projectId: 'proj:1',
                status: 'open',
                title: '没派活的 Work',
                number: 8,
                ownerBotId: 'bot-owner',
                executorBotId: 'bot-owner',
                executorKind: 'owner',
            },
        ];
        mocks.summaries = {
            'w-noworker': { rows: [{ id: 'i1', number: 1, workitem: '做', status: 'open' }], leases: [] },
        };
        await renderColumn();
        const { getWorkView } = await import('../src/workbench/workView');
        expect(getWorkView().placeholderChat).toBeNull();
        const wrap = container.querySelector('[data-work-card-wrap="w-noworker"]')!;
        expect(wrap.getAttribute('data-work-expanded')).toBe('false');
        const header = container.querySelector('[data-work-card="w-noworker"]') as HTMLButtonElement;
        await act(async () => header.click());
        expect(wrap.getAttribute('data-work-expanded')).toBe('true');
        const placeholder = getWorkView().placeholderChat;
        expect(placeholder).not.toBeNull();
        expect(placeholder).toMatchObject({
            workId: 'w-noworker',
            projectId: 'proj:1',
            workTitle: '没派活的 Work',
            number: 8,
        });
        // 告诉用户发生了什么
        expect(placeholder?.reason).toContain('owner');
        // 没 worker 会话 → 不导航到 worker 会话
        expect(mocks.opened).toEqual([]);
        // 再点一次：折叠列表，但占位聊天窗仍开着（打开聊天窗不受展开/折叠影响）
        await act(async () => header.click());
        expect(wrap.getAttribute('data-work-expanded')).toBe('false');
        expect(getWorkView().placeholderChat?.workId).toBe('w-noworker');
    });

    it('u2：完全没有执行者的 Work —— 占位聊天窗说明「还没有执行者」', async () => {
        mocks.works = [
            { id: 'w-noexec', projectId: 'proj:1', status: 'open', title: '没执行者', number: 12 },
        ];
        mocks.summaries = {
            'w-noexec': { rows: [{ id: 'i1', number: 1, workitem: '做', status: 'open' }], leases: [] },
        };
        await renderColumn();
        const botCard = container.querySelector('[data-work-worker="w-noexec"]') as HTMLButtonElement;
        await act(async () => botCard.click());
        const { getWorkView } = await import('../src/workbench/workView');
        expect(getWorkView().placeholderChat?.reason).toContain('还没有执行者');
        expect(getWorkView().placeholderChat?.number).toBe(12);
    });
});

describe('导航栏点 bot / subbot → 工作视图定位聚焦（2026-12-31 Work #311）', () => {
    async function triggerFocus(target: { kind: 'project' | 'worker'; id: string }): Promise<void> {
        const { requestBotFocus } = await import('../src/workbench/workView');
        await act(async () => {
            requestBotFocus(target);
        });
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 20));
        });
    }

    it('点 subbot（worker 会话）：滚到对应 Work 卡并聚焦 worker bot 卡，然后清掉请求', async () => {
        mocks.selectedChat = { id: 'sess-active', type: 'worker' };
        await renderColumn();
        const wrap = container.querySelector<HTMLElement>('[data-work-card-wrap="w-open"]');
        const bot = container.querySelector<HTMLElement>('[data-work-worker="w-open"]');
        expect(wrap).not.toBeNull();
        expect(bot).not.toBeNull();
        const scroll = vi.fn();
        const focus = vi.fn();
        wrap!.scrollIntoView = scroll as unknown as HTMLElement['scrollIntoView'];
        bot!.focus = focus as unknown as HTMLElement['focus'];
        await triggerFocus({ kind: 'worker', id: 'sess-active' });
        expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
        expect(focus).toHaveBeenCalledWith(expect.objectContaining({ preventScroll: true }));
        expect(wrap?.getAttribute('data-work-selected')).toBe('true');
        const { getWorkView } = await import('../src/workbench/workView');
        expect(getWorkView().botFocus).toBeNull();
    });

    it('点 bot（项目行）：滚到 dir bot 卡并聚焦', async () => {
        mocks.selectedChat = { id: 'proj:1', type: 'project', title: '项目一' };
        await renderColumn();
        const dirCard = container.querySelector<HTMLElement>('[data-dir-bot-entry="true"]');
        expect(dirCard).not.toBeNull();
        const scroll = vi.fn();
        const focus = vi.fn();
        dirCard!.scrollIntoView = scroll as unknown as HTMLElement['scrollIntoView'];
        dirCard!.focus = focus as unknown as HTMLElement['focus'];
        await triggerFocus({ kind: 'project', id: 'proj:1' });
        expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: 'center' }));
        expect(focus).toHaveBeenCalledWith(expect.objectContaining({ preventScroll: true }));
        expect(dirCard?.className ?? '').toContain('border-sky-400');
        const { getWorkView } = await import('../src/workbench/workView');
        expect(getWorkView().botFocus).toBeNull();
    });

    it('别的项目的聚焦请求不影响本列', async () => {
        mocks.selectedChat = { id: 'proj:1', type: 'project', title: '项目一' };
        await renderColumn();
        const dirCard = container.querySelector<HTMLElement>('[data-dir-bot-entry="true"]');
        const scroll = vi.fn();
        dirCard!.scrollIntoView = scroll as unknown as HTMLElement['scrollIntoView'];
        await triggerFocus({ kind: 'project', id: 'proj:other' });
        expect(scroll).not.toHaveBeenCalled();
    });
});
