// WorkflowPage.tsx —— 工作流盒流页（独立路由 `/workflow/:id`，2026-12-02）。
//
// 形态照 docs/plans/demo/2026-12-02-workflow-boxflow.html：
//   · 纵向的栏 = 节点，工作单元从左向右流动；
//   · 拆分节点：大盒子内部展开成小盒子（包含关系，大盒子本身不被消耗）；
//   · 开发/审核：一次一个（执行位 + 排队位）；
//   · 聚合：同构的空盒子（虚线位），小盒子逐个填满，满了整体继续向前（不需要合并）。
//
// 引擎：React Flow（@xyflow/react）—— 不自绘；缩放/平移/小地图/连线都交给它，
// 坐标由状态算（栏固定、单元位置 = 它在哪个节点的哪个位置）。
//
// 2026-12-02 用户定：**单元的基本信息直接显示在盒子里**，不做右侧列表。
// 每个单元盒子 = 「W1 · 标题 · 状态」，点盒子看它的执行记录。

import { ReactFlow, Background, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import * as React from 'react';

import { useAddress } from '@diy-agent/entity-chat';

/** 一个单元在流程里的位置 */
type UnitState = 'queued' | 'dev' | 'review' | 'passed' | 'rejected' | 'collected';

interface DemoUnit {
    readonly id: string;
    readonly title: string;
    readonly state: UnitState;
    readonly latest: string;
    readonly history: readonly {
        readonly at: string;
        readonly node: string;
        readonly attempt: number;
        readonly verdict: 'pass' | 'reject' | 'running' | 'done';
        readonly note: string;
    }[];
}

/** 静态演示：3 个单元，W1 已通过（落在聚合格 0）、W2 在开发执行（第 2 次，打回过）、W3 在开发排队 */
const DEMO_UNITS: readonly DemoUnit[] = [
    {
        id: 'W1',
        title: '认证模块说明',
        state: 'collected',
        latest: '已通过 · 已落位聚合',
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
        state: 'queued',
        latest: '排队（开发一次一个）',
        history: [{ at: '10:02', node: 'dev', attempt: 1, verdict: 'running', note: '等 W2 让出执行位' }],
    },
];

/* ── 坐标（画布坐标，单位 px，**固定 1:1 不缩放**）────────────────────────
   2026-12-02 用户定：不是图形编辑器 —— 不要自动缩放/放大按钮，只要左右拖动。
   5 个栏：宽 264、间距 24 → x = 0 / 288 / 576 / 864 / 1152（总宽 1392）
   容器（拆分/聚合）：栏内偏 4，宽 256、高 144；容器内 3 个单元盒子：x = 8 / 92 / 176
   开发/审核栏：执行位 y=72；排队位 y=152 / 216                          */
const LANE_W = 264;
const LANES = [
    { key: 'entry', label: '入口', scope: 'run' },
    { key: 'split', label: '拆分', scope: 'split' },
    { key: 'dev', label: '开发', scope: 'unit' },
    { key: 'review', label: '审核', scope: 'unit' },
    { key: 'agg', label: '聚合', scope: 'run' },
] as const;

const CHIP_W = 80;
const CHIP_H = 56;

function laneX(index: number): number {
    return index * (LANE_W + 24);
}

function boxPos(index: number): { x: number; y: number } {
    return { x: laneX(index) + 4, y: 72 };
}

function slotPos(boxIndex: number, slot: number): { x: number; y: number } {
    const base = boxPos(boxIndex);
    return { x: base.x + 4 + slot * 84, y: base.y + 36 };
}

function unitPos(laneIndex: number, which: 'exec' | 'queue', queueIndex = 0): { x: number; y: number } {
    const x = laneX(laneIndex) + (LANE_W - CHIP_W) / 2;
    return { x, y: which === 'exec' ? 72 : 152 + queueIndex * 64 };
}

const NODE_TYPES: NodeTypes = {
    lane: LaneNode,
    box: BoxNode,
    chip: ChipNode,
};

function buildNodes(): Node[] {
    const nodes: Node[] = [];
    LANES.forEach((lane, index) => {
        nodes.push({
            id: `lane-${lane.key}`,
            type: 'lane',
            position: { x: laneX(index), y: 0 },
            data: { label: lane.label, scope: lane.scope },
            draggable: false,
            selectable: false,
        });
    });
    nodes.push({
        id: 'box-split',
        type: 'box',
        position: boxPos(1),
        data: {
            title: '工作单元（拆分）',
            tone: 'sky',
            units: DEMO_UNITS.map((unit) => ({ id: unit.id, state: unit.state })),
        },
        draggable: false,
        selectable: false,
    });
    nodes.push({
        id: 'box-agg',
        type: 'box',
        position: boxPos(4),
        data: { title: '聚合（1/3）', tone: 'emerald' },
        draggable: false,
        selectable: false,
    });

    // 单元：W1 在聚合格 0、W2 在开发执行位、W3 在开发排队位
    nodes.push(...DEMO_UNITS.map((unit) => {
        const position =
            unit.id === 'W1'
                ? slotPos(4, 0)
                : unit.id === 'W2'
                  ? unitPos(2, 'exec')
                  : unitPos(2, 'queue', 0);
        return {
            id: `chip-${unit.id}`,
            type: 'chip',
            position,
            data: {
                label: unit.id,
                title: unit.title,
                state: unit.state,
                latest: unit.latest,
            },
            draggable: false,
        } satisfies Node;
    }));
    return nodes;
}

const NODES = buildNodes();

/** 栏节点：虚线框 + 标题 + 执行范围 */
function LaneNode({ data }: NodeProps): React.JSX.Element {
    const label = String(data['label'] ?? '');
    const scope = String(data['scope'] ?? '');
    return (
        <div className="flex h-80 w-64 flex-col gap-2 rounded-lg border-2 border-dashed border-border bg-muted/10 p-2">
            <div className="flex items-center gap-1.5 text-xs">
                <span className="size-1.5 rounded-full bg-muted-foreground/50" />
                <span className="font-medium">{label}</span>
                <span className="rounded-full border border-border px-1.5 text-[10px] text-muted-foreground">{scope}</span>
            </div>
        </div>
    );
}

/** 容器节点：大盒子（拆分 / 聚合），内部是 3 个单元位 */
function BoxNode({ data }: NodeProps): React.JSX.Element {
    const title = String(data['title'] ?? '');
    const tone = String(data['tone'] ?? 'sky');
    const units = (data['units'] ?? []) as { id: string; state: UnitState }[];
    const border = tone === 'emerald' ? 'border-emerald-500/50 bg-emerald-500/5' : 'border-sky-500/50 bg-sky-500/5';
    const slot = tone === 'emerald' ? 'border-emerald-500/30' : 'border-border/60';
    return (
        <div className={`flex h-36 w-64 flex-col gap-1 rounded-md border p-2 ${border}`}>
            <div className="text-[10px] text-muted-foreground">{title}</div>
            <div className="flex flex-1 gap-1">
                {Array.from({ length: 3 }, (_, index) => {
                    const unit = units[index];
                    return (
                        <div
                            key={index}
                            className={`flex flex-1 flex-col items-center justify-center gap-0.5 rounded border-2 border-dashed ${slot}`}
                        >
                            {unit === undefined ? null : (
                                <>
                                    <span className="font-mono text-[10px]">{unit.id}</span>
                                    <span className="text-[9px] text-muted-foreground">{stateLabel(unit.state)}</span>
                                </>
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

const STATE_STYLE: Record<UnitState, string> = {
    queued: 'border-border bg-muted/20 text-muted-foreground',
    dev: 'border-sky-500/50 bg-sky-500/10 text-sky-500',
    review: 'border-violet-500/50 bg-violet-500/10 text-violet-500',
    passed: 'border-emerald-500/50 bg-emerald-500/10 text-emerald-500',
    rejected: 'border-destructive/50 bg-destructive/10 text-destructive',
    collected: 'border-emerald-500/50 bg-emerald-500/10 text-emerald-500',
};

/** 单元节点：基本信息直接在盒子里（W1 · 标题 · 状态） */
function ChipNode({ data }: NodeProps): React.JSX.Element {
    const label = String(data['label'] ?? '');
    const title = String(data['title'] ?? '');
    const state = (data['state'] ?? 'queued') as UnitState;
    return (
        <div className={`flex h-14 w-20 flex-col justify-between rounded-md border px-1.5 py-1 ${STATE_STYLE[state]}`}>
            <div className="flex items-center gap-1">
                <span className="font-mono text-[11px] font-semibold">{label}</span>
                <span className="line-clamp-2 text-[10px] leading-tight opacity-80">{title}</span>
            </div>
            <div className="text-[10px] opacity-90">{stateLabel(state)}</div>
        </div>
    );
}

export function WorkflowPage(): React.JSX.Element {
    const address = useAddress();
    const [selected, setSelected] = React.useState(DEMO_UNITS[0]?.id ?? '');
    const unit = DEMO_UNITS.find((item) => item.id === selected) ?? DEMO_UNITS[0];

    return (
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
            {/* 顶部：标题 + 状态 + 动作 */}
            <div className="flex shrink-0 items-center gap-3">
                <div className="min-w-0">
                    <div className="truncate text-sm font-semibold">工作流 · 模块说明拆分与审核</div>
                    <div className="truncate text-xs text-muted-foreground">
                        {address.page} / {address.id || '（未指定 run）'} · 演示数据 · 拖动平移（比例固定，不缩放）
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

            {/* 盒流主区（React Flow） */}
            <div className="h-96 w-full shrink-0 overflow-hidden rounded-lg border border-border bg-card">
                <ReactFlow
                    className="h-full w-full"
                    nodes={NODES}
                    edges={[]}
                    nodeTypes={NODE_TYPES}
                    fitView={false}
                    defaultViewport={{ x: 12, y: 8, zoom: 1 }}
                    minZoom={1}
                    maxZoom={1}
                    zoomOnScroll={false}
                    zoomOnPinch={false}
                    zoomOnDoubleClick={false}
                    panOnDrag
                    proOptions={{ hideAttribution: true }}
                    nodesDraggable={false}
                    nodesConnectable={false}
                    elementsSelectable={false}
                    onNodeClick={(_, node) => {
                        if (node.type === 'chip' && typeof node.id === 'string' && node.id.startsWith('chip-')) {
                            setSelected(node.id.slice('chip-'.length));
                        }
                    }}
                >
                    <Background gap={16} size={1} />
                </ReactFlow>
            </div>

            {/* 执行记录（点单元盒子切换） */}
            <div className="shrink-0 rounded-lg border border-border bg-card p-3">
                <div className="pb-2 text-xs text-muted-foreground">
                    执行记录 · {unit.id} {unit.title}（点上面的单元盒子切换）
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
    if (state === 'dev') return '开发中';
    if (state === 'review') return '审核中';
    if (state === 'passed' || state === 'collected') return '已通过';
    return '打回';
}
