// WorkflowNodesRail.tsx —— 工作流对话页的**左栏节点栈**（2026-12-04 用户要的设计 D）。
//
// 为什么按「节点」而不是按 bot 排：一个 run 里真正在产出的单位是「节点 × 工作项」
// （dev 做 w1、review 评 w1 是两条执行片）。按节点看，人一眼能回答
// 「这条产线上排了哪些活、谁在做、上下文与花费多少」；按 bot 看会把两次执行混成一颗头像。
//
// 层次（照 kanban-milestone-planner 的做法）：节点是大卡（`bg-muted/30`），
// 工作项是嵌在里面的小卡（`bg-card` + 细描边 + 微阴影）—— 靠**语义 token 的底色差**分层，
// 不靠层层重描边。已完成的收进一个折叠节点，不占视野。
//
// 点小卡 = 「滚到右栏那条工作项的当前轮次」：由父组件解析出 itemId 再交给 surface。

import * as React from 'react';

import { contextWindowOf, useBotRows, useBots, useProviders, useStore } from '@diy-agent/entity-chat';
import { Button } from '@diy-agent/ui-shadcn';

import type { WorkflowStatus } from './workflowRun';
import { useBotCosts } from './WorkflowBotsBar';

type StepRun = WorkflowStatus['stepRuns'][number];

/** 卡片状态：同一份判据（最新执行记录的 status），四档 + 排队 */
type CardState = 'running' | 'queued' | 'passed' | 'rejected' | 'failed';

const STATE_TEXT: Record<CardState, string> = {
    running: '在做',
    queued: '排队',
    passed: '完成',
    rejected: '打回',
    failed: '失败',
};

const STATE_DOT: Record<CardState, string> = {
    running: 'bg-sky-400',
    queued: 'bg-muted-foreground/50',
    passed: 'bg-emerald-400',
    rejected: 'bg-amber-400',
    failed: 'bg-destructive',
};

function stateOf(latest: StepRun | undefined): CardState {
    if (latest === undefined) return 'queued';
    const status = latest.status;
    if (status === 'running') return 'running';
    if (status === 'passed') return 'passed';
    if (status === 'rejected') return 'rejected';
    if (status === 'failed' || status === 'cancelled') return 'failed';
    return 'queued';
}

/** 「3m12s」——只到秒，不写「刚刚 / 3 分钟前」：这是**跑了多久**，不是时间点 */
function durationText(ms: number): string {
    if (ms < 60_000) return `${String(Math.max(1, Math.round(ms / 1000)))}s`;
    const minutes = Math.floor(ms / 60_000);
    const seconds = Math.round((ms % 60_000) / 1000);
    if (minutes < 60) return `${String(minutes)}m${seconds === 0 ? '' : String(seconds) + 's'}`;
    return `${String(Math.floor(minutes / 60))}h${String(minutes % 60)}m`;
}

interface Card {
    readonly key: string;
    readonly unitId: string;
    readonly nodeId: string;
    readonly title: string;
    /** 服务哪几条需求（显示 r1 / r2） */
    readonly needs: readonly string[];
    readonly state: CardState;
    /** 已经跑了多久（running）或跑了多久（passed：finishedAt - createdAt） */
    readonly since: number | undefined;
}

/**
 * 某个节点下、某个工作项的那张卡：取**最新一次**执行（打回重跑后只有最新那次有意义）。
 */
function cardsOf(data: WorkflowStatus, nodeId: string): readonly Card[] {
    const byUnit = new Map<string, StepRun>();
    for (const run of data.stepRuns) {
        if (run.nodeId !== nodeId || run.unitId === null) continue;
        const previous = byUnit.get(run.unitId);
        if (previous === undefined || run.updatedAt >= previous.updatedAt) byUnit.set(run.unitId, run);
    }
    const now = Date.now();
    return data.items
        .filter((item) => item.dropped !== true)
        .map((item) => {
            const latest = byUnit.get(item.id);
            const state = stateOf(latest);
            const since =
                latest === undefined
                    ? undefined
                    : latest.finishedAt === null
                      ? now - latest.createdAt
                      : latest.finishedAt - latest.createdAt;
            return {
                key: `${nodeId}:${item.id}`,
                unitId: item.id,
                nodeId,
                title: item.title,
                needs: item.covers ?? [],
                state,
                since,
            };
        });
}

/**
 * 已完成的虚拟节点：所有 `passed` 的执行片。
 * 只放在这里（不再按节点各留一份历史）—— 用户 2026-12-04：「不需要上一轮，加已完成的虚拟节点」。
 */
function passedCards(data: WorkflowStatus): readonly Card[] {
    const titles = new Map(data.items.map((item) => [item.id, item] as const));
    const latest = new Map<string, StepRun>();
    for (const run of data.stepRuns) {
        if (run.unitId === null) continue;
        const key = `${run.nodeId}:${run.unitId}`;
        const previous = latest.get(key);
        if (previous === undefined || run.updatedAt >= previous.updatedAt) latest.set(key, run);
    }
    const out: Card[] = [];
    for (const [key, run] of latest) {
        if (run.status !== 'passed' || run.unitId === null) continue;
        const item = titles.get(run.unitId);
        out.push({
            key: `done:${key}`,
            unitId: run.unitId,
            nodeId: run.nodeId,
            title: item?.title ?? run.unitId,
            needs: item?.covers ?? [],
            state: 'passed',
            since: run.finishedAt === null ? undefined : run.finishedAt - run.createdAt,
        });
    }
    return out;
}

export function WorkflowNodesRail({
    data,
    onFocus,
}: {
    data: WorkflowStatus;
    onFocus: (unitId: string, nodeId: string) => void;
}): React.JSX.Element {
    const store = useStore();
    const providers = useProviders();
    const bots = useBots();
    const { rows } = useBotRows(true);
    const costs = useBotCosts();
    const [doneOpen, setDoneOpen] = React.useState(false);

    const roomId = data.roomId ?? '';
    const sessions = store.sessions[roomId] ?? [];

    /** bot 行：模型 / 上下文用量 / 花费（三条都取自各自的真源：BotRow、session stats、usage 聚合） */
    const botLine = (botId: string): React.JSX.Element | null => {
        if (botId === '') return null;
        const modelKey = rows.find((row) => row.botId === botId)?.modelKey ?? bots[botId]?.modelKey ?? '';
        const tokens = sessions.find((session) => session.botId === botId)?.stats.tokens ?? 0;
        const window = contextWindowOf(providers, modelKey);
        const ratio = window === undefined || window === 0 ? undefined : Math.min(1, tokens / window);
        const cost = costs.get(botId);
        // 大卡头已经写了节点名，这里只补「用的哪个模型 + 上下文占用 + 花费」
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

    const card = (item: Card): React.JSX.Element => (
        <button
            key={item.key}
            type="button"
            onClick={() => {
                onFocus(item.unitId, item.nodeId);
            }}
            title="定位到这条工作项在右栏的当前轮次"
            className="rounded-lg border border-border/60 bg-card px-2 py-1.5 text-left shadow-xs transition-colors hover:bg-accent/40"
        >
            <div className="flex items-baseline gap-1.5 text-sm">
                <span className="font-mono text-xs text-muted-foreground">{item.unitId}</span>
                <span className="min-w-0 truncate">{item.title}</span>
                {item.needs.length > 0 && (
                    <span className="shrink-0 text-xs text-muted-foreground/80">{item.needs.join(' ')}</span>
                )}
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 pl-6 text-xs text-muted-foreground">
                <span className={`size-1.5 shrink-0 rounded-full ${STATE_DOT[item.state]}`} />
                {STATE_TEXT[item.state]}
                {item.since !== undefined && item.state !== 'queued' && (
                    <span className="tabular-nums">· {durationText(item.since)}</span>
                )}
            </div>
        </button>
    );

    const done = passedCards(data);

    return (
        <aside className="flex w-80 shrink-0 flex-col gap-2.5 overflow-y-auto border-r border-border p-2.5">
            {data.steps.map((stepId) => {
                const nodeId = stepId;
                const cards = cardsOf(data, nodeId);
                const running = cards.filter((item) => item.state === 'running').length;
                const queued = cards.filter((item) => item.state === 'queued').length;
                const botId = data.stepBots[nodeId] ?? '';
                return (
                    <section key={nodeId} className="rounded-xl border border-border/60 bg-muted/30 p-2">
                        <div className="flex items-baseline gap-1.5 px-1 pb-1.5 text-xs text-muted-foreground">
                            <span className="font-mono text-sm text-foreground">{nodeId}</span>
                            <span className="ml-auto tabular-nums">
                                <span className={running > 0 ? 'text-sky-400' : ''}>{String(running)} 跑</span>
                                {' · '}
                                {String(queued)} 排
                            </span>
                        </div>
                        {botLine(botId)}
                        <div className="flex flex-col gap-1.5">
                            {cards.length === 0 ? (
                                <div className="px-1 pb-1 text-xs text-muted-foreground">还没有工作项</div>
                            ) : (
                                cards.map(card)
                            )}
                        </div>
                    </section>
                );
            })}

            {/* 已完成的虚拟节点：默认折叠，点开才占空间；一条都没完成时它整个不出现 */}
            {done.length > 0 && (
            <section className="rounded-xl border border-border/60 bg-muted/20">
                <Button
                    variant="ghost"
                    onClick={() => setDoneOpen((open) => !open)}
                    className="flex h-9 w-full justify-start gap-1.5 rounded-xl px-2 text-xs text-muted-foreground"
                >
                    <span className={doneOpen ? 'transition-transform rotate-90' : 'transition-transform'}>▸</span>
                    <span className="text-foreground">已完成</span>
                    <span className="tabular-nums">({String(done.length)})</span>
                </Button>
                {doneOpen && <div className="flex flex-col gap-1.5 px-2 pb-2">{done.map(card)}</div>}
            </section>
            )}
        </aside>
    );
}
