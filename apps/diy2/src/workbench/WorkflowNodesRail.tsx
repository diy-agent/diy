// WorkflowNodesRail.tsx —— 工作流对话页的**左栏节点栈**（2026-12-04 设计 D，晚些时候按用户反馈改过）。
//
// 为什么按「节点」而不是按 bot 排：一个 run 里真正在产出的单位是「节点 × 工作项」
// （dev 做 w1、review 评 w1 是两条执行片）。按节点看，人一眼能回答
// 「这条产线上排了哪些活、谁在做、上下文与花费多少」；按 bot 看会把两次执行混成一颗头像。
//
// 层次（照 kanban-milestone-planner 的做法）：节点是大卡（`bg-muted/30`），
// 工作项是嵌在里面的小卡（`bg-card` + 细描边 + 微阴影）—— 靠**语义 token 的底色差**分层。
//
// 交互（2026-12-04 用户第二轮反馈）：
//   · 工作项卡**点开**才列出它的全部执行记录（dev 通过 / review 打回…），卡本身不跳转；
//   · **只有执行记录能点** —— 点了才滚到聊天里那一条真实记录（按 `stepRunId` 精确定位，
//     不是「该工作项的最新一条」）；
//   · 工作项卡上带「当前走到哪个节点」的进度（各节点一列点 + 当前节点名）；
//   · 左栏宽度可拖（240~560）。
//
// 已完成的执行片收进折叠节点；一条都没完成时它不出现。

import * as React from 'react';

import { contextWindowOf, useBotRows, useBots, useProviders, useStore } from '@diy-agent/entity-chat';
import { Button } from '@diy-agent/ui-shadcn';

import type { WorkflowStatus } from './workflowRun';
import { useBotCosts } from './WorkflowBotsBar';

type StepRun = WorkflowStatus['stepRuns'][number];

type RecordState = 'running' | 'queued' | 'passed' | 'rejected' | 'failed';

const RECORD_TEXT: Record<RecordState, string> = {
    running: '在做',
    queued: '排队',
    passed: '通过',
    rejected: '打回',
    failed: '失败',
};

const RECORD_DOT: Record<RecordState, string> = {
    running: 'bg-sky-400',
    queued: 'bg-muted-foreground/50',
    passed: 'bg-emerald-400',
    rejected: 'bg-amber-400',
    failed: 'bg-destructive',
};

function stateOf(run: StepRun): RecordState {
    const status = run.status;
    if (status === 'running') return 'running';
    if (status === 'passed') return 'passed';
    if (status === 'rejected') return 'rejected';
    if (status === 'failed' || status === 'cancelled') return 'failed';
    return 'queued';
}

/** 「3m12s」——只说**跑了多久**，不写时间点 */
function durationText(ms: number): string {
    if (ms < 60_000) return `${String(Math.max(1, Math.round(ms / 1000)))}s`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    if (minutes < 60) return `${String(minutes)}m${seconds === 0 ? '' : String(seconds) + 's'}`;
    return `${String(Math.floor(minutes / 60))}h${String(minutes % 60)}m`;
}

function clockText(at: number): string {
    const date = new Date(at);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/** 打回原因（`submit_step_result` 的 value.reason）；没有就是空串 */
function reasonOf(run: StepRun): string {
    const value = (run.output as { value?: { reason?: string } } | null)?.value;
    return typeof value?.reason === 'string' ? value.reason : '';
}

/** 某个工作项在**每个节点**上的最新状态（= 它这条产线走到哪了） */
function laneOf(data: WorkflowStatus, unitId: string): readonly { node: string; state: RecordState }[] {
    return data.steps.map((node) => {
        const latest = data.stepRuns
            .filter((run) => run.nodeId === node && run.unitId === unitId)
            .sort((left, right) => right.updatedAt - left.updatedAt)[0];
        return { node, state: latest === undefined ? 'queued' : stateOf(latest) };
    });
}

/** 这个工作项当前停在哪：running 优先，其次第一个排队，最后是记录过的最后一个节点 */
function currentNodeOf(lane: readonly { node: string; state: RecordState }[]): string | undefined {
    return (
        lane.find((entry) => entry.state === 'running')?.node ??
        lane.find((entry) => entry.state === 'queued')?.node ??
        lane[lane.length - 1]?.node
    );
}

/** 某个工作项的全部执行记录（跨节点，时间倒序）：dev 的实现、review 的评审都在这里 */
function recordsOf(data: WorkflowStatus, unitId: string): readonly StepRun[] {
    return data.stepRuns
        .filter((run) => run.unitId === unitId)
        .slice()
        .sort((left, right) => right.createdAt - left.createdAt);
}

export function WorkflowNodesRail({
    data,
    onFocusRecord,
}: {
    data: WorkflowStatus;
    /** 点执行记录：滚到聊天里那一条（按 stepRunId 定位） */
    onFocusRecord: (record: { stepRunId: string; unitId: string; nodeId: string }) => void;
}): React.JSX.Element {
    const store = useStore();
    const providers = useProviders();
    const bots = useBots();
    const { rows } = useBotRows(true);
    const costs = useBotCosts();
    const [doneOpen, setDoneOpen] = React.useState(false);
    /** 展开的工作项（key = unitId，跨节点展开同一份记录列表） */
    const [openUnits, setOpenUnits] = React.useState<ReadonlySet<string>>(new Set());

    const [width, setWidth] = React.useState(320);
    const dragging = React.useRef(false);
    const asideRef = React.useRef<HTMLElement | null>(null);
    React.useEffect(() => {
        const move = (event: MouseEvent): void => {
            if (!dragging.current) return;
            const left = asideRef.current?.getBoundingClientRect().left ?? 0;
            setWidth(Math.min(560, Math.max(240, event.clientX - left)));
        };
        const up = (): void => {
            dragging.current = false;
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
        return () => {
            window.removeEventListener('mousemove', move);
            window.removeEventListener('mouseup', up);
        };
    }, []);

    const roomId = data.roomId ?? '';
    const sessions = store.sessions[roomId] ?? [];

    const toggleUnit = (unitId: string): void => {
        setOpenUnits((previous) => {
            const next = new Set(previous);
            if (next.has(unitId)) next.delete(unitId);
            else next.add(unitId);
            return next;
        });
    };

    /** bot 行：模型短名 + 上下文占用 + 花费（大卡头已写节点名，这里不重复） */
    const botLine = (botId: string): React.JSX.Element | null => {
        if (botId === '') return null;
        const modelKey = rows.find((row) => row.botId === botId)?.modelKey ?? bots[botId]?.modelKey ?? '';
        const tokens = sessions.find((session) => session.botId === botId)?.stats.tokens ?? 0;
        const window = contextWindowOf(providers, modelKey);
        const ratio = window === undefined || window === 0 ? undefined : Math.min(1, tokens / window);
        const cost = costs.get(botId);
        const model = modelKey === '' ? '' : (modelKey.split('/').pop() ?? modelKey);
        return (
            <div className="flex items-center gap-1.5 px-1 pb-2 text-xs text-muted-foreground">
                {model !== '' && <span className="min-w-0 truncate">{model}</span>}
                {ratio !== undefined && (
                    <>
                        <span className="h-0.75 w-10 shrink-0 overflow-hidden rounded-full bg-border">
                            <span
                                className={`block h-full ${ratio >= 0.8 ? 'bg-amber-400' : 'bg-muted-foreground/60'}`}
                                style={{ width: `${String(Math.round(ratio * 100))}%` }}
                            />
                        </span>
                        <span className="tabular-nums">{String(Math.round(ratio * 100))}%</span>
                    </>
                )}
                {cost !== undefined && <span className="ml-auto tabular-nums opacity-75">${cost.toFixed(4)}</span>}
            </div>
        );
    };

    /** 执行记录的一行：只有它能点（点了滚到聊天里那一条） */
    const recordRow = (run: StepRun): React.JSX.Element => {
        const state = stateOf(run);
        const since = run.finishedAt === null ? Date.now() - run.createdAt : run.finishedAt - run.createdAt;
        const reason = reasonOf(run);
        return (
            <button
                key={run.id}
                type="button"
                onClick={() => {
                    onFocusRecord({ stepRunId: run.id, unitId: run.unitId ?? '', nodeId: run.nodeId });
                }}
                title="滚到聊天里这一条执行记录"
                className="flex items-baseline gap-1.5 rounded-md px-1.5 py-1 text-left text-xs hover:bg-accent/50"
            >
                <span className={`size-1.5 shrink-0 translate-y-1 rounded-full ${RECORD_DOT[state]}`} />
                <span className="shrink-0 font-mono">{run.nodeId}</span>
                <span className="shrink-0">{RECORD_TEXT[state]}</span>
                {reason !== '' && state === 'rejected' && (
                    <span className="min-w-0 truncate text-muted-foreground/80">{reason}</span>
                )}
                <span className="ml-auto shrink-0 tabular-nums text-muted-foreground/70">
                    {clockText(run.createdAt)} · {durationText(since)}
                </span>
            </button>
        );
    };

    /** 工作项卡：标题 + 需求 + 「走到哪」的节点进度 + 展开后的执行记录 */
    const unitCard = (unitId: string, nodeId: string): React.JSX.Element | null => {
        const item = data.items.find((entry) => entry.id === unitId);
        if (item === undefined || item.dropped === true) return null;
        const lane = laneOf(data, unitId);
        const current = lane.find((entry) => entry.state === 'running') ?? lane.find((entry) => entry.state === 'queued');
        const open = openUnits.has(unitId);
        const records = recordsOf(data, unitId);
        const latest = records[0];
        const state = latest === undefined ? 'queued' : stateOf(latest);
        return (
            <div key={`${nodeId}:${unitId}`} className="rounded-lg border border-border/60 bg-card shadow-xs">
                <button
                    type="button"
                    onClick={() => {
                        toggleUnit(unitId);
                    }}
                    className="flex w-full flex-col gap-1 rounded-lg px-2 py-1.5 text-left hover:bg-accent/30"
                >
                    <div className="flex items-baseline gap-1.5 text-sm">
                        <span className="font-mono text-xs text-muted-foreground">{item.id}</span>
                        <span className="min-w-0 truncate">{item.title}</span>
                        {(item.covers ?? []).length > 0 && (
                            <span className="shrink-0 text-xs text-muted-foreground/80">{item.covers?.join(' ')}</span>
                        )}
                    </div>
                    <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        {/* 在这条产线上走到哪：每个节点一颗点，走过的实心、当前的高亮 */}
                        <span className="flex items-center gap-0.5">
                            {lane.map((entry) => (
                                <span
                                    key={entry.node}
                                    title={`${entry.node}：${RECORD_TEXT[entry.state]}`}
                                    className={`size-1.5 rounded-full ${
                                        entry.state === 'running'
                                            ? 'bg-sky-400'
                                            : entry.state === 'passed'
                                              ? 'bg-emerald-400'
                                              : entry.state === 'rejected'
                                                ? 'bg-amber-400'
                                                : entry.state === 'failed'
                                                  ? 'bg-destructive'
                                                  : 'bg-muted-foreground/30'
                                    }`}
                                />
                            ))}
                        </span>
                        <span className="shrink-0">
                            {current === undefined ? '全部走完' : `在 ${current.node}`}
                        </span>
                        <span className="flex items-center gap-1">
                            <span className={`size-1.5 rounded-full ${RECORD_DOT[state]}`} />
                            {RECORD_TEXT[state]}
                        </span>
                        <span className="ml-auto shrink-0 tabular-nums">{records.length} 条记录</span>
                    </div>
                </button>
                {open && (
                    <div className="flex flex-col gap-0.5 border-t border-border/60 px-1 py-1">
                        {records.length === 0 ? (
                            <div className="px-1 py-1 text-xs text-muted-foreground">还没有执行记录</div>
                        ) : (
                            records.map(recordRow)
                        )}
                    </div>
                )}
            </div>
        );
    };

    /** 已完成：只有一条记录都没展开价值时也留着（用户要能回看），默认折叠 */
    const doneUnits = data.items.filter((item) => {
        if (item.dropped === true) return false;
        const lane = laneOf(data, item.id);
        return lane.length > 0 && lane.every((entry) => entry.state === 'passed');
    });

    return (
        <>
            <aside
                ref={asideRef}
                style={{ width }}
                className="flex shrink-0 flex-col gap-2.5 overflow-y-auto border-r border-border p-2.5"
            >
                {data.steps.map((nodeId) => {
                    const runs = data.stepRuns.filter((run) => run.nodeId === nodeId);
                    const current = data.stepRuns.filter(
                        (run) => run.nodeId === nodeId && run.status === 'running',
                    ).length;
                    const queued = data.stepRuns.filter((run) => run.nodeId === nodeId && run.status === 'queued').length;
                    const botId = data.stepBots[nodeId] ?? '';
                    /*
                     * 每个工作项**只出现在它当前的节点**下（用户 2026-12-04）：
                     *   有 running 的节点 → 否则第一个 queued 的节点 → 否则最后一个有记录的节点。
                     * 全部走完的进「已完成」，不在这里重复。
                     * 展开后看到的是它**跨节点的全部执行记录**（dev 的实现 + review 的评审）。
                     */
                    const cardsHere = data.items.filter((item) => {
                        if (item.dropped === true) return false;
                        const lane = laneOf(data, item.id);
                        if (lane.length > 0 && lane.every((entry) => entry.state === 'passed')) return false;
                        return currentNodeOf(lane) === nodeId;
                    });
                    return (
                        <section key={nodeId} className="rounded-xl border border-border/60 bg-muted/30 p-2">
                            <div className="flex items-baseline gap-1.5 px-1 pb-1.5 text-xs text-muted-foreground">
                                <span className="font-mono text-sm text-foreground">{nodeId}</span>
                                <span className="ml-auto tabular-nums">
                                    <span className={current > 0 ? 'text-sky-400' : ''}>{String(current)} 跑</span>
                                    {' · '}
                                    {String(queued)} 排
                                </span>
                            </div>
                            {botLine(botId)}
                            <div className="flex flex-col gap-1.5">
                                {cardsHere.length === 0 ? (
                                    <div className="px-1 pb-1 text-xs text-muted-foreground">
                                        {data.items.length === 0 ? '还没有工作项' : '这一节点还没排到'}
                                    </div>
                                ) : (
                                    cardsHere.map((item) => unitCard(item.id, nodeId))
                                )}
                            </div>
                        </section>
                    );
                })}

                {doneUnits.length > 0 && (
                    <section className="rounded-xl border border-border/60 bg-muted/20">
                        <Button
                            variant="ghost"
                            onClick={() => setDoneOpen((open) => !open)}
                            className="flex h-9 w-full justify-start gap-1.5 rounded-xl px-2 text-xs text-muted-foreground"
                        >
                            <span className={doneOpen ? 'rotate-90 transition-transform' : 'transition-transform'}>
                                ▸
                            </span>
                            <span className="text-foreground">已完成</span>
                            <span className="tabular-nums">({String(doneUnits.length)})</span>
                        </Button>
                        {doneOpen && (
                            <div className="flex flex-col gap-1.5 px-2 pb-2">
                                {doneUnits.map((item) => unitCard(item.id, data.steps[data.steps.length - 1] ?? ''))}
                            </div>
                        )}
                    </section>
                )}
            </aside>

            {/* 拖拽条：左右宽度（240~560），整条都可抓，比 1px 线好点中 */}
            <div
                role="separator"
                aria-orientation="vertical"
                onMouseDown={(event) => {
                    dragging.current = true;
                    event.preventDefault();
                }}
                className="w-1 shrink-0 cursor-col-resize bg-transparent transition-colors hover:bg-border"
            />
        </>
    );
}
