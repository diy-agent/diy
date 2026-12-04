// TaskWorkflows.tsx —— 任务页左栏的「工作流」view（2026-12-03 用户要的）。
//
// 用户原话：「给任务的左栏加一个 viewtab，工作流，把任务所属的工作流卡片 list 显示出来，
// 点击后跳转」。它与「目标 / 详情」并列在左栏（`area('detail')`），回答的是
// 「这个任务跑过哪些工作流、各自到哪了」—— 工作流自己的页面在 `/workflow/<id>`。
//
// 数据只读 `workflow.list(taskId)`：轻量（不带 stepRuns），所以敢 5 秒轮一次。
// 卡片上的进度按「第几步 / 共几步」说 —— 那就是 `index` 与 `steps`，不必再拉 status。

import * as React from 'react';

import { addressOf, diy2, navigate, useSelectedRoom } from '@diy-agent/entity-chat';

/** `workflow.list` 的一行（server: apps/diy2/server/workflow.ts 的 list） */
interface RunRow {
    runId: string;
    roomId: string | null;
    templateId: string;
    status: string;
    cursor: string | null;
    round: number;
    steps: string[];
    index: number;
    title: string;
    total: number;
    /** 需求进度（有 brief 的 run 才有） */
    needs?: { met: number; total: number };
    startedAt: number;
    updatedAt: number;
}

const STATUS_STYLE: Record<string, { text: string; tone: string }> = {
    running: { text: '运行中', tone: 'border-sky-500/40 bg-sky-500/10 text-sky-500' },
    paused: { text: '已暂停', tone: 'border-amber-500/40 bg-amber-500/10 text-amber-500' },
    blocked: { text: '卡住', tone: 'border-destructive/40 bg-destructive/10 text-destructive' },
    completed: { text: '已完成', tone: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500' },
    cancelled: { text: '已终止', tone: 'border-border bg-muted/40 text-muted-foreground' },
};

function agoText(at: number): string {
    const minutes = Math.max(0, Math.round((Date.now() - at) / 60000));
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${String(minutes)} 分钟前`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${String(hours)} 小时前`;
    return `${String(Math.round(hours / 24))} 天前`;
}

/** 终态（已完成 / 已终止）收进「历史工作流」：它们不再需要盯着看 */
function isHistory(run: RunRow): boolean {
    return run.status === 'completed' || run.status === 'cancelled';
}

function RunCard({ run }: { run: RunRow }): React.JSX.Element {
    const style =
        STATUS_STYLE[run.status] ??
        ({ text: run.status, tone: 'border-border bg-muted/40 text-muted-foreground' } as const);
    const stepText =
        run.steps.length === 0
            ? '—'
            : run.index >= 0 && run.index < run.steps.length
              ? `${run.steps[run.index] ?? ''}（${String(run.index + 1)}/${String(run.steps.length)}）`
              : `全部走完（${String(run.steps.length)} 步）`;
    return (
        <button
            type="button"
            onClick={() => {
                navigate(addressOf('workflow', run.runId));
            }}
            className="block w-full rounded-lg border border-border bg-card p-2.5 text-left text-xs hover:bg-accent/40"
        >
            <div className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate font-medium" title={run.title}>
                    {run.title === '' ? run.runId : run.title}
                </span>
                <span className={`shrink-0 rounded-full border px-1.5 text-[10px] ${style.tone}`}>{style.text}</span>
            </div>
            <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="font-mono">{stepText}</span>
                {/* 需求批次：卡片先说要满足的需求，工作项只在没有需求边界时说 */}
                {run.needs !== undefined ? (
                    <span>
                        · 需求 {String(run.needs.met)}/{String(run.needs.total)}
                    </span>
                ) : (
                    run.total > 1 && <span>· {String(run.total)} 个工作项</span>
                )}
                <span className="ml-auto shrink-0">{agoText(run.updatedAt)}</span>
            </div>
            <div className="mt-0.5 font-mono text-[10px] text-muted-foreground/70">
                {run.templateId} · {run.runId}
            </div>
        </button>
    );
}

export function TaskWorkflowsView(): React.JSX.Element {
    const room = useSelectedRoom();
    const taskId = room?.id ?? '';
    const [rows, setRows] = React.useState<readonly RunRow[]>([]);
    const [error, setError] = React.useState('');
    /** 历史工作流默认收起（2026-12-03 用户：已完成的不该占着列表头部） */
    const [historyOpen, setHistoryOpen] = React.useState(false);

    React.useEffect(() => {
        if (taskId === '') return;
        let alive = true;
        const load = (): void => {
            void diy2.workflow
                .list(taskId)
                .then((result) => {
                    if (!alive) return;
                    setRows((result as { runs?: RunRow[] }).runs ?? []);
                    setError('');
                })
                .catch((reason: unknown) => {
                    if (alive) setError(reason instanceof Error ? reason.message : String(reason));
                });
        };
        load();
        const timer = setInterval(load, 5000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [taskId]);

    if (taskId === '') {
        return <div className="p-3 text-xs text-muted-foreground">先选一个任务</div>;
    }

    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2 text-xs">
                <span className="font-medium">工作流</span>
                <span className="text-muted-foreground">{String(rows.length)} 条</span>
                {error !== '' && <span className="truncate text-destructive">{error}</span>}
            </div>
            <div className="min-h-0 flex-1 space-y-2 overflow-auto p-2">
                {rows.length === 0 && (
                    <div className="p-2 text-xs text-muted-foreground">
                        这个任务还没有跑过工作流。
                        <div className="mt-1">在对话里发 `/workflow/&lt;模板&gt; 一句话需求` 就能起一个。</div>
                    </div>
                )}
                {rows.filter((run) => !isHistory(run)).map((run) => (
                    <RunCard key={run.runId} run={run} />
                ))}
                {(() => {
                    const history = rows.filter(isHistory);
                    if (history.length === 0) return null;
                    return (
                        <div className="pt-1">
                            {/* 已完成 / 已终止收成一栏（用户 2026-12-03：「已完成的汇总为历史工作流，默认折叠」）——
                                它们不再需要盯，平铺会把「正在跑的那条」挤下去 */}
                            <button
                                type="button"
                                onClick={() => setHistoryOpen((value) => !value)}
                                className="flex w-full items-center gap-1 rounded-md px-1 py-1 text-[11px] text-muted-foreground hover:bg-accent/40"
                            >
                                <span className="w-3 shrink-0">{historyOpen ? '▾' : '▸'}</span>
                                <span>历史工作流</span>
                                <span className="ml-1">（{String(history.length)}）</span>
                            </button>
                            {historyOpen && (
                                <div className="mt-1 space-y-2">
                                    {history.map((run) => (
                                        <RunCard key={run.runId} run={run} />
                                    ))}
                                </div>
                            )}
                        </div>
                    );
                })()}
            </div>
        </div>
    );
}
