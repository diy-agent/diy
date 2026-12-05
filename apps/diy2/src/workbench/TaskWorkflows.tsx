// TaskWorkflows.tsx —— 任务页左栏的「工作流」view（2026-12-03 用户要的）。
//
// 用户原话：「给任务的左栏加一个 viewtab，工作流，把任务所属的工作流卡片 list 显示出来，
// 点击后跳转」。它与「目标 / 详情」并列在左栏（`area('detail')`），回答的是
// 「这个任务跑过哪些工作流、各自到哪了」—— 工作流自己的页面在 `/workflow/<id>`。
//
// 数据只读 `workflow.list(taskId)`：轻量（不带 stepRuns），所以敢 5 秒轮一次。
// 卡片上的进度按「第几步 / 共几步」说 —— 那就是 `index` 与 `steps`，不必再拉 status。

import * as React from 'react';

import { addressOf, diy2, navigate, openEntity, useSelectedRoom } from '@diy-agent/entity-chat';

/** `flow.list` 的一行 = 新版快照（阶段 / 需求文档 / 验收项） */
interface RunRow {
    runId: string;
    taskId: string;
    title: string;
    templateId: string;
    stages: { id: string; name: string; actor: string; advance: string }[];
    currentStage: string | null;
    status: 'running' | 'waiting' | 'blocked' | 'paused' | 'completed' | 'cancelled';
    acceptance: { id: string; text: string; botDone: boolean; humanDone: boolean }[];
    round: number;
    updatedAt: number;
}

const STATUS_TEXT: Record<RunRow['status'], string> = {
    running: '进行中',
    waiting: '等人',
    blocked: '卡住',
    paused: '已暂停',
    completed: '已完成',
    cancelled: '已取消',
};

function isHistory(run: RunRow): boolean {
    return run.status === 'completed' || run.status === 'cancelled';
}

function agoText(at: number): string {
    const minutes = Math.round((Date.now() - at) / 60000);
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${String(minutes)}m`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${String(hours)}h`;
    return `${String(Math.round(hours / 24))}d`;
}

/** 一张流程卡：标题 / 状态 / 当前阶段 / 验收进度 */
function RunCard({ run }: { run: RunRow }): React.JSX.Element {
    const index = run.stages.findIndex((stage) => stage.id === run.currentStage);
    const stageText =
        run.status === 'completed'
            ? `全部走完（${String(run.stages.length)} 段）`
            : index >= 0
              ? `${run.stages[index]?.name ?? ''}（${String(index + 1)}/${String(run.stages.length)}）`
              : '—';
    const humanDone = run.acceptance.filter((item) => item.humanDone).length;
    const tone =
        run.status === 'blocked'
            ? 'border-amber-500/40 text-amber-400'
            : run.status === 'waiting'
              ? 'border-sky-500/40 text-sky-400'
              : run.status === 'completed'
                ? 'border-emerald-500/40 text-emerald-400'
                : run.status === 'cancelled'
                  ? 'border-destructive/40 text-destructive'
                  : 'border-border text-muted-foreground';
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
                <span className={`shrink-0 rounded-full border px-1.5 text-[10px] ${tone}`}>
                    {STATUS_TEXT[run.status]}
                </span>
            </div>
            <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
                <span className="font-mono">{stageText}</span>
                {run.acceptance.length > 0 && (
                    <span>
                        · 验收 {String(humanDone)}/{String(run.acceptance.length)}
                    </span>
                )}
                <span className="ml-auto shrink-0">{agoText(run.updatedAt)}</span>
            </div>
            <div className="mt-0.5 font-mono text-[10px] text-muted-foreground/70">
                {run.templateId} · {run.runId}
            </div>
        </button>
    );
}

/** 新建一次流程（新版：一个 run = 一个单元 + 阶段序列） */
function NewFlowForm({ taskId, onDone }: { taskId: string; onDone: () => void }): React.JSX.Element {
    const [title, setTitle] = React.useState('');
    const [doc, setDoc] = React.useState('');
    const [acceptance, setAcceptance] = React.useState('');
    const [templateId, setTemplateId] = React.useState('dev-review');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');

    const submit = (): void => {
        if (title.trim() === '') {
            setError('先给个短标题');
            return;
        }
        setBusy(true);
        setError('');
        void diy2.flow
            .start({
                taskId,
                title: title.trim(),
                // 按钮也是「一次发言」：合成一句原始文本先落任务对话（用户 2026-12-05 定的通道）
                speech: `/workflow/${templateId} ${title.trim()}${doc.trim() === '' ? '' : `\n\n${doc.trim()}`}`,
                templateId,
                doc: doc.trim(),
                acceptance: acceptance
                    .split('\n')
                    .map((line) => line.trim())
                    .filter((line) => line !== ''),
            })
            .then((result) => {
                const run = result as { runId?: string };
                // 先用 `openEntity` 刷一次列表：这间 room 是刚建的，旧列表里没有它，
                // 直接 `navigate` 会被当坏地址吞成「原地不动」
                if (run.runId !== undefined) void openEntity(addressOf('workflow', run.runId));
                onDone();
            })
            .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
            .finally(() => setBusy(false));
    };

    return (
        <div className="mb-2 rounded-lg border border-border bg-card p-2 text-xs">
            <div className="mb-1.5 flex items-center gap-1.5">
                <input
                    value={title}
                    onChange={(event) => setTitle(event.target.value)}
                    placeholder="短标题（如：加个负载检查脚本）"
                    className="h-7 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-sky-500/50"
                />
                <select
                    value={templateId}
                    onChange={(event) => setTemplateId(event.target.value)}
                    className="h-7 rounded-md border border-border bg-background px-1 text-xs outline-none"
                >
                    <option value="dev-review">开发评审</option>
                    <option value="dev-review-pr">开发评审 + PR</option>
                </select>
            </div>
            <textarea
                value={doc}
                onChange={(event) => setDoc(event.target.value)}
                placeholder="要做什么、边界在哪（bot 会读它）"
                className="mb-1.5 min-h-16 w-full resize-y rounded-md border border-border bg-background p-1.5 text-xs outline-none focus:border-sky-500/50"
            />
            <textarea
                value={acceptance}
                onChange={(event) => setAcceptance(event.target.value)}
                placeholder="验收项，一行一条（怎么算做完）"
                className="mb-1.5 min-h-12 w-full resize-y rounded-md border border-border bg-background p-1.5 text-xs outline-none focus:border-sky-500/50"
            />
            {error !== '' && <div className="mb-1 text-destructive">{error}</div>}
            <div className="flex justify-end gap-1.5">
                <button type="button" className="rounded-md px-2 py-1 text-muted-foreground hover:bg-accent" onClick={onDone}>
                    取消
                </button>
                <button
                    type="button"
                    disabled={busy}
                    className="rounded-md bg-primary px-2 py-1 text-primary-foreground disabled:opacity-50"
                    onClick={submit}
                >
                    {busy ? '启动中…' : '启动'}
                </button>
            </div>
        </div>
    );
}

export function TaskWorkflowsView(): React.JSX.Element {
    const room = useSelectedRoom();
    const taskId = room?.id ?? '';
    const [rows, setRows] = React.useState<readonly RunRow[]>([]);
    const [error, setError] = React.useState('');
    /** 历史工作流默认收起（2026-12-03 用户：已完成的不该占着列表头部） */
    const [historyOpen, setHistoryOpen] = React.useState(false);
    const [creating, setCreating] = React.useState(false);

    React.useEffect(() => {
        if (taskId === '') return;
        let alive = true;
        const load = (): void => {
            void diy2.flow
                .list(taskId)
                .then((result) => {
                    if (!alive) return;
                    // flow.list 的返回是 `{ rows }`（旧 workflow.list 是 `{ runs }`）—— 写错字段列表永远空
                    setRows((result as { rows?: RunRow[] }).rows ?? []);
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
                <button
                    type="button"
                    onClick={() => setCreating((value) => !value)}
                    className="ml-auto rounded-md border border-border px-2 py-0.5 text-xs hover:bg-accent"
                >
                    {creating ? '取消' : '+ 新建'}
                </button>
                {error !== '' && <span className="truncate text-destructive">{error}</span>}
            </div>
            <div className="min-h-0 flex-1 space-y-2 overflow-auto p-2">
                {creating && <NewFlowForm taskId={taskId} onDone={() => setCreating(false)} />}
                {rows.length === 0 && !creating && (
                    <div className="p-2 text-xs text-muted-foreground">
                        这个任务还没有跑过流程。
                        <div className="mt-1">点右上「+ 新建」，或在对话里让助手起一个。</div>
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
