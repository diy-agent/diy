// WorkflowPage.tsx —— 工作流盒流页（独立路由 `/workflow/:id`，2026-12-02）。
//
// 形态照 docs/plans/demo/2026-12-02-workflow-page.html 与 2026-12-02-workflow-boxflow.html：
//   · 纵向的栏 = 节点，工作单元从左向右流动；
//   · 拆分节点：大盒子内部展开成小盒子（包含关系，大盒子本身不被消耗）；
//   · 开发/审核：一次一个（执行位 + 排队位）；
//   · 聚合：同构的空盒子（虚线位），小盒子逐个填满，满了整体继续向前（不需要合并）。
//
// 现在接的是**静态演示数据**（ui-first，用户 2026-12-02 定）：先把形态跑起来，
// 后端（WorkSet/StepRun + tick 调度）接上后把 DEMO 换成真实 run 数据即可，
// 组件结构不用改。

import * as React from 'react';

import { useAddress } from '@diy-agent/entity-chat';

/** 一个单元在流程里的位置 */
type UnitState = 'queued' | 'dev' | 'review' | 'passed' | 'rejected' | 'collected';

interface DemoUnit {
    readonly id: string;
    readonly title: string;
    readonly state: UnitState;
    /** 最近一条执行记录（人话） */
    readonly latest: string;
    readonly history: readonly {
        readonly at: string;
        readonly node: string;
        readonly attempt: number;
        readonly verdict: 'pass' | 'reject' | 'running' | 'done';
        readonly note: string;
    }[];
}

/** 静态演示：拆成 3 个单元，W1 已通过、W2 在 dev 第 2 次（打回过）、W3 在 dev 排队，W4 已落位聚合 */
const DEMO_UNITS: readonly DemoUnit[] = [
    {
        id: 'W1',
        title: '认证模块说明',
        state: 'passed',
        latest: '已通过',
        history: [
            { at: '10:01', node: 'dev', attempt: 1, verdict: 'done', note: '写 OAuth 说明' },
            { at: '10:18', node: 'review', attempt: 1, verdict: 'pass', note: '结构清楚' },
        ],
    },
    {
        id: 'W2',
        title: '登录页说明',
        state: 'dev',
        latest: '打回后重做（第 2 次）',
        history: [
            { at: '10:02', node: 'dev', attempt: 1, verdict: 'done', note: '写登录流程' },
            { at: '10:20', node: 'review', attempt: 1, verdict: 'reject', note: '缺错误处理' },
            { at: '10:31', node: 'dev', attempt: 2, verdict: 'running', note: '补错误处理' },
        ],
    },
    {
        id: 'W3',
        title: '测试说明',
        state: 'dev',
        latest: '排队（开发一次一个）',
        history: [{ at: '10:02', node: 'dev', attempt: 1, verdict: 'running', note: '等 W2 让出执行位' }],
    },
];

const NODES = [
    { key: 'entry', label: '入口', scope: 'run' },
    { key: 'split', label: '拆分', scope: 'split' },
    { key: 'dev', label: '开发', scope: 'unit' },
    { key: 'review', label: '审核', scope: 'unit' },
    { key: 'agg', label: '聚合', scope: 'run' },
] as const;

const STATE_STYLE: Record<UnitState, string> = {
    queued: 'border-border text-muted-foreground',
    dev: 'border-sky-500/40 bg-sky-500/10 text-sky-500',
    review: 'border-violet-500/40 bg-violet-500/10 text-violet-500',
    passed: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500',
    rejected: 'border-destructive/40 bg-destructive/10 text-destructive',
    collected: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500',
};

export function WorkflowPage(): React.JSX.Element {
    const address = useAddress();
    const [selected, setSelected] = React.useState(0);
    const unit = DEMO_UNITS[selected] ?? DEMO_UNITS[0];

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-4">
            {/* 顶部：标题 + 状态 + 动作 */}
            <div className="flex items-center gap-3">
                <div className="min-w-0">
                    <div className="truncate text-sm font-semibold">工作流 · 模块说明拆分与审核</div>
                    <div className="truncate text-xs text-muted-foreground">
                        {address.page} / {address.id || '（未指定 run）'} · 演示数据
                    </div>
                </div>
                <span className="ml-auto rounded-full border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-xs text-sky-500">
                    运行中
                </span>
                <button type="button" className="h-7 rounded-md border border-border px-3 text-xs hover:bg-accent">
                    暂停
                </button>
                <button type="button" className="h-7 rounded-md border border-border px-3 text-xs text-destructive hover:bg-destructive/10">
                    停止
                </button>
            </div>

            <div className="flex min-h-0 flex-1 gap-3">
                {/* 盒流主区 */}
                <div className="min-w-0 flex-1 overflow-auto rounded-lg border border-border bg-card p-4">
                    <div className="flex min-w-[720px] gap-2">
                        {NODES.map((node) => (
                            <div key={node.key} className="flex min-w-0 flex-1 flex-col items-center gap-2">
                                <div className="flex items-center gap-1.5 text-xs">
                                    <span className="size-1.5 rounded-full bg-muted-foreground/50" />
                                    <span className="font-medium">{node.label}</span>
                                    <span className="rounded-full border border-border px-1.5 text-[10px] text-muted-foreground">
                                        {node.scope}
                                    </span>
                                </div>
                                <div className="min-h-40 w-full rounded-md border border-dashed border-border/60 p-2">
                                    {node.key === 'split' ? <SplitBox /> : null}
                                    {node.key === 'agg' ? <AggBox /> : null}
                                    {node.key === 'dev' ? <DevLane /> : null}
                                    {node.key === 'review' ? <ReviewLane /> : null}
                                </div>
                            </div>
                        ))}
                    </div>
                </div>

                {/* 单元列表 */}
                <aside className="w-60 shrink-0 overflow-auto rounded-lg border border-border bg-card p-2">
                    <div className="px-1 pb-1 text-xs text-muted-foreground">单元（{DEMO_UNITS.length}）</div>
                    <div className="space-y-1">
                        {DEMO_UNITS.map((item, index) => (
                            <button
                                key={item.id}
                                type="button"
                                onClick={() => setSelected(index)}
                                className={
                                    index === selected
                                        ? 'w-full rounded-md border border-sky-500/40 bg-sky-500/5 px-2 py-1.5 text-left'
                                        : 'w-full rounded-md border border-transparent px-2 py-1.5 text-left hover:bg-accent'
                                }
                            >
                                <div className="flex items-center gap-1.5 text-xs">
                                    <span className="font-mono">{item.id}</span>
                                    <span className="truncate text-muted-foreground">{item.title}</span>
                                    <span
                                        className={`ml-auto rounded-full border px-1.5 text-[10px] ${STATE_STYLE[item.state]}`}
                                    >
                                        {stateLabel(item.state)}
                                    </span>
                                </div>
                                <div className="mt-0.5 truncate text-[11px] text-muted-foreground">{item.latest}</div>
                            </button>
                        ))}
                    </div>
                </aside>
            </div>

            {/* 执行记录 */}
            <div className="rounded-lg border border-border bg-card p-3">
                <div className="pb-2 text-xs text-muted-foreground">
                    执行记录 · {unit.id} {unit.title}
                </div>
                <div className="space-y-1">
                    {unit.history.map((entry) => (
                        <div
                            key={`${entry.node}-${String(entry.attempt)}-${entry.at}`}
                            className="grid grid-cols-[64px_88px_1fr] items-center gap-3 border-b border-dashed border-border/60 py-1 text-xs last:border-0"
                        >
                            <span className="font-mono text-muted-foreground">{entry.at}</span>
                            <span className="font-mono">
                                {entry.node} #{entry.attempt}
                            </span>
                            <span className="flex items-center gap-2">
                                <span
                                    className={
                                        entry.verdict === 'pass' || entry.verdict === 'done'
                                            ? 'rounded-full border border-emerald-500/40 bg-emerald-500/10 px-1.5 text-[10px] text-emerald-500'
                                            : entry.verdict === 'reject'
                                              ? 'rounded-full border border-destructive/40 bg-destructive/10 px-1.5 text-[10px] text-destructive'
                                              : 'rounded-full border border-sky-500/40 bg-sky-500/10 px-1.5 text-[10px] text-sky-500'
                                    }
                                >
                                    {entry.verdict === 'pass'
                                        ? '通过'
                                        : entry.verdict === 'reject'
                                          ? '打回'
                                          : entry.verdict === 'done'
                                            ? '完成'
                                            : '进行中'}
                                </span>
                                <span className="truncate text-muted-foreground">{entry.note}</span>
                            </span>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

function stateLabel(state: UnitState): string {
    if (state === 'queued') return '排队';
    if (state === 'dev') return '开发';
    if (state === 'review') return '审核';
    if (state === 'passed' || state === 'collected') return '通过';
    return '打回';
}

/** 拆分节点：大盒子内部 3 个小盒子（包含关系） */
function SplitBox(): React.JSX.Element {
    return (
        <div className="mx-auto flex h-28 w-36 flex-col rounded-md border border-sky-500/40 bg-sky-500/5 p-1.5">
            <div className="pb-1 text-[10px] text-muted-foreground">工作单元</div>
            <div className="flex flex-1 gap-1">
                {['W1', 'W2', 'W3'].map((id) => (
                    <div
                        key={id}
                        className="flex flex-1 items-center justify-center rounded border border-sky-500/40 bg-sky-500/10 font-mono text-[10px] text-sky-500"
                    >
                        {id}
                    </div>
                ))}
            </div>
        </div>
    );
}

/** 开发节点：执行位 + 排队位 */
function DevLane(): React.JSX.Element {
    return (
        <div className="flex h-full flex-col items-center gap-1.5">
            <div className="flex w-full items-center justify-center rounded border border-sky-500/40 bg-sky-500/10 py-1 font-mono text-[10px] text-sky-500">
                W2 执行中
            </div>
            <div className="text-[10px] text-muted-foreground">排队</div>
            <div className="w-full rounded border border-dashed border-border/60 py-1 text-center font-mono text-[10px] text-muted-foreground">
                W3
            </div>
        </div>
    );
}

/** 审核节点：W1 已通过（执行位空） */
function ReviewLane(): React.JSX.Element {
    return (
        <div className="flex h-full flex-col items-center gap-1.5">
            <div className="flex w-full items-center justify-center rounded border border-emerald-500/40 bg-emerald-500/10 py-1 font-mono text-[10px] text-emerald-500">
                W1 已通过
            </div>
            <div className="text-[10px] text-muted-foreground">排队</div>
            <div className="w-full rounded border border-dashed border-border/60 py-1 text-center text-[10px] text-muted-foreground">
                空
            </div>
        </div>
    );
}

/** 聚合节点：同构空盒，W1 已落位（1/3） */
function AggBox(): React.JSX.Element {
    return (
        <div className="mx-auto flex h-28 w-36 flex-col rounded-md border border-emerald-500/40 bg-emerald-500/5 p-1.5">
            <div className="pb-1 text-[10px] text-muted-foreground">聚合（1/3）</div>
            <div className="flex flex-1 gap-1">
                <div className="flex flex-1 items-center justify-center rounded border border-emerald-500/40 bg-emerald-500/10 font-mono text-[10px] text-emerald-500">
                    W1
                </div>
                {['', ''].map((slot, index) => (
                    <div
                        key={index}
                        className="flex flex-1 items-center justify-center rounded border border-dashed border-border/60 text-[10px] text-muted-foreground"
                    >
                        空
                    </div>
                ))}
            </div>
        </div>
    );
}
