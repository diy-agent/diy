// TaskWorkflows.tsx —— 「这个容器跑过哪些工作流」的列表（任务页 / 项目页左栏的「工作流」view）。
//
// 位置史（都被用户推翻过，写下来免得再走回头路）：
//   · 12-03 用户要在任务左栏加 view；12-05 挪到右侧（理由「左栏答容器是什么、右侧答它跑出过什么」）；
//   · 12-06 用户第五、六条又改回左栏 —— 因为工作流**对话**要开在中间 viewset，入口（列表）
//     必须就在旁边；左右各一边时点一条 run 得横跨整页，而右侧那一列还要放资产。
//   现在：列表在左栏选，对话在中间看；同一份组件同时挂 task 与 project，只换容器 id。
//
// 每条卡片的落点是**宿主容器的子 URL**（`/task/<id>/workflow/<runId>` /
// `/project/<local>/workflow/<runId>`）：点一下不离开容器页，中间那个「工作流对话」tab
// 由 `pages.tsx` 的 `useSubPageFocus` 打开并聚焦。旧的独立页 `/workflow/<id>` 仍然打得开（老链接）。
//
// 数据只读 `flow.list(容器 id)`：轻量快照（阶段 / 需求文档 / 验收项），所以敢 5 秒轮一次。
// 卡片上的进度按「第几步 / 共几步」说 —— 那就是 `index` 与 `steps`，不必再拉 status。
// 历史（completed / cancelled）仍在**这里**列（折叠），导航栏才过滤 —— 这里就是它的入口。

import type { FlowReason } from '@diy-agent/entity-runtime';
import * as React from 'react';

import { addressOf, diy2, openEntity, useAddress, useSelectedRoom, withSub } from '@diy-agent/entity-chat';
import { flowStatusText } from './flowStatus';

/** `flow.list` 的一行 = 新版快照（阶段 / 需求文档 / 验收项）。
 *
 * 状态与 `FlowPage` 的 `Snapshot['status']` 同源（真源 `flow_runs.status`）：
 * `queued | running | pending | completed | failed | cancelled` —— 没有 waiting / blocked / paused
 *（那是旧工作流模型的残留，写在这里只会让卡片状态永远对不上）。
 */
interface RunRow {
    runId: string;
    taskId: string;
    title: string;
    /** 这条 run 用的 spec id */
    specId: string;
    stages: { id: string; name: string; actor: string; advance: string }[];
    currentStage: string | null;
    // u34：`failed` 已从「pending 的一个原因」提成独立状态，这里必须一起加
    status: 'queued' | 'running' | 'pending' | 'completed' | 'failed' | 'cancelled';
    /**
     * pending 的原因（`flow_runs.reason`）。
     *
     * 类型用 `FlowReason`（`flowStatus.ts` 从 entity-runtime 转出的那个），不写宽带 `string`：
     * 宽了就只能瞎塞给 `flowStatusText`（它要枚举值），窄了才知道哪个原因有中文。
     */
    reason?: FlowReason | null;
    acceptance: { id: string; text: string; botDone: boolean; humanDone: boolean }[];
    round: number;
    updatedAt: number;
}

// 状态词与原因文案共用一份（`flowStatus.ts`）。以前这里自己写了一份，漂到
// `waiting / blocked / paused`（旧模型的残留，运行时永远不会出现）。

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
function RunCard({ run, onOpen }: { run: RunRow; onOpen: (runId: string) => void }): React.JSX.Element {
    const index = run.stages.findIndex((stage) => stage.id === run.currentStage);
    const stageText =
        run.status === 'completed'
            ? `全部走完（${String(run.stages.length)} 段）`
            : index >= 0
              ? `${run.stages[index]?.name ?? ''}（${String(index + 1)}/${String(run.stages.length)}）`
              : '—';
    const humanDone = run.acceptance.filter((item) => item.humanDone).length;
    // 色调只认新口径（u34 起 failed 是独立状态，不再靠 `pending + reason` 组合判）：
    // 失败琥珀、搁置天蓝、完成绿、取消红。
    // 旧 `waiting / blocked / paused` 已没有对应状态，留着只会让分支永远走不到。
    const failed = run.status === 'failed';
    const tone =
        failed
            ? 'border-amber-500/40 text-amber-400'
            : run.status === 'pending'
              ? 'border-sky-500/40 text-sky-400'
              : run.status === 'completed'
                ? 'border-emerald-500/40 text-emerald-400'
                : run.status === 'cancelled'
                  ? 'border-destructive/40 text-destructive'
                  : 'border-border text-muted-foreground';
    return (
        <button
            type="button"
            /*
             * 点一张卡 = **在任务页里聚焦这条 run**（2026-12-06 用户第七条的落点）：
             * 地址变成 `/task/<id>/workflow/<runId>`，页面自己会把中间切开到「工作流对话」。
             *
             * 以前这里跳 `/workflow/<runId>`（一个独立页），代价是一进去就离开了任务 ——
             * 看不到任务的对话、也看不到别的 run。旧页仍然在（旧链接不烂），但不再从这里进。
             */
            onClick={() => {
                onOpen(run.runId);
            }}
            className="block w-full rounded-lg border border-border bg-card p-2.5 text-left text-xs hover:bg-accent/40"
        >
            <div className="flex items-center gap-1.5">
                <span className="min-w-0 flex-1 truncate font-medium" title={run.title}>
                    {run.title === '' ? run.runId : run.title}
                </span>
                <span className={`shrink-0 rounded-full border px-1.5 text-[10px] ${tone}`}>
                    {/*
                     * **带 reason 一起问**（2026-12-05）：不带的话，`pending + failed` 在卡片上
                     * 只会显示「搁置」，而详情页显示「这一步失败了」—— 同一份数据两句话说。
                     * 也不自己拼「失败」二字：那个词属于 `FLOW_REASON_TEXT`，两份写必然漂。
                     */}
                    {flowStatusText(run.status, run.reason)}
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
                {run.specId} · {run.runId}
            </div>
        </button>
    );
}

/** 新建一次流程（新版：一个 run = 一个单元 + 阶段序列） */
function NewFlowForm({
    ownerId,
    onDone,
    onStarted,
}: {
    ownerId: string;
    onDone: () => void;
    onStarted: (runId: string) => void;
}): React.JSX.Element {
    const [title, setTitle] = React.useState('');
    const [doc, setDoc] = React.useState('');
    const [acceptance, setAcceptance] = React.useState('');
    const [specId, setSpecId] = React.useState('dev-review');
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState('');
    /** 跟 `acceptance` 的提交口径一致：按行拆、丢空行，全空 = 没验收项 */
    const acceptanceItems = acceptance
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '');
    const acceptanceEmpty = acceptanceItems.length === 0;

    const submit = (): void => {
        if (title.trim() === '') {
            setError('先给个短标题');
            return;
        }
        setBusy(true);
        setError('');
        void diy2.flow
            .start({
                // 容器 id（任务或项目都行）：`flow.start` 按实体实际类型推导归属
                taskId: ownerId,
                title: title.trim(),
                // 按钮也是「一次发言」：合成一句原始文本先落任务对话（用户 2026-12-05 定的通道）
                speech: `/workflow/${specId} ${title.trim()}${doc.trim() === '' ? '' : `\n\n${doc.trim()}`}`,
                // flow.start 的入参（u153 起统一叫 specId）
                specId,
                doc: doc.trim(),
                acceptance: acceptanceItems,
            })
            .then((result) => {
                const run = result as { runId?: string };
                // 刚建出来的 run 还不在 rooms 列表里：`onStarted` 走 `openEntity`（先刷新再导航），
                // 否则地址会被当成坏地址静默落回原地（2026-12-05 踩过）
                if (run.runId !== undefined) onStarted(run.runId);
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
                    value={specId}
                    onChange={(event) => setSpecId(event.target.value)}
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
                className={`min-h-12 w-full resize-y rounded-md border bg-background p-1.5 text-xs outline-none focus:border-sky-500/50 ${
                    acceptanceEmpty ? 'mb-1 border-amber-500/40' : 'mb-1.5 border-border'
                }`}
            />
            {/*
             * 验收项留空要当场说清后果（2026-12-05 用户：「acceptance 可以补上」）。
             *
             * 不阻断启动（很多探索性工作一时说不出验收项），但也不能静默：
             * 空的时候 bot 收到的提示词里根本没有「验收项」那段，它只被告知
             * 「必须调用 submit_step_result」，却不知道什么算做完 —— 实测就是
             * 连做 34 分钟不交结论。所以这里把代价写在眼前。
             */}
            {acceptanceEmpty && (
                <div className="mb-1.5 text-xs text-amber-500/90">
                    没填验收项：bot 不知道「什么算做完」，很可能一直做却交不出结论。至少写一条。
                </div>
            )}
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
    /**
     * 归属容器 id（任务或项目）。名字不叫 `taskId`：这个组件已经两边共用了，
     * 叫 taskId 会让人以为项目那条路径不存在（正是 2026-12-05 那个 bug 的形状）。
     */
    const ownerId = room?.id ?? '';
    /*
     * 点一条 run = 把**当前这一页的地址**换成「它 + 子页」（2026-12-06 用户第七条）。
     *
     * 为什么要基于 `address` 而不是自己拼 `/task/<id>`：这一列在任务页与项目页都用
     * （项目发起的 run 走 `/project/<local>/workflow/<runId>`），拿地址加子页两边都自动对。
     */
    const address = useAddress();
    const openRun = React.useCallback(
        (runId: string) => {
            void openEntity(withSub(address, addressOf('workflow', runId)));
        },
        [address],
    );
    const [rows, setRows] = React.useState<readonly RunRow[]>([]);
    const [error, setError] = React.useState('');
    /** 历史工作流默认收起（2026-12-03 用户：已完成的不该占着列表头部） */
    const [historyOpen, setHistoryOpen] = React.useState(false);
    const [creating, setCreating] = React.useState(false);

    React.useEffect(() => {
        if (ownerId === '') return;
        let alive = true;
        const load = (): void => {
            void diy2.flow
                .list(ownerId)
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
    }, [ownerId]);

    if (ownerId === '') {
        return <div className="p-3 text-xs text-muted-foreground">先选一个任务或项目</div>;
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
                {creating && (
                    <NewFlowForm ownerId={ownerId} onDone={() => setCreating(false)} onStarted={openRun} />
                )}
                {rows.length === 0 && !creating && (
                    <div className="p-2 text-xs text-muted-foreground">
                        这里还没有跑过流程。
                        <div className="mt-1">点右上「+ 新建」，或在对话里让助手起一个。</div>
                    </div>
                )}
                {rows.filter((run) => !isHistory(run)).map((run) => (
                    <RunCard key={run.runId} run={run} onOpen={openRun} />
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
                                        <RunCard key={run.runId} run={run} onOpen={openRun} />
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
