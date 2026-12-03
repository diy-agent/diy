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
// 数据（2026-12-02 接真）：`workflow.status(runId)` → workSet（plan 拆出的单元）
// + stepRuns（每个单元的执行记录）。3 秒轮询一次（这一步要看到它在动）。
// 没有 workSet 的历史实例（dev-review 单线）退回「按 steps 显示游标」的简单形态。

import { ReactFlow, Background, NodeToolbar, Position, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import * as React from 'react';

import { ShadcnSurface, useAddress } from '@diy-agent/entity-chat';

import {
    act,
    approve as approveRun,
    getSnapshot,
    resolveBlocked as resolveBlockedRun,
    subscribe as subscribeRun,
    toggleConfig,
    type RunSnapshot,
    type WorkItemView,
    type WorkflowStatus,
} from './workflowRun';

interface UnitView {
    readonly id: string;
    readonly title: string;
    /** 单元当前所在的栏（steps 下标） */
    readonly lane: number;
    readonly state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
    readonly verdict: 'pass' | 'reject' | 'unknown';
    /** 失败原因（谁、哪一步、为什么）—— 卡片上直接说，省得人去翻对话 */
    readonly failReason?: string;
    /** 最近一次执行的 id（点卡片看详情用） */
    readonly stepRunId?: string;
}


/** 叶子 = 可执行的项（父项只是分组，不占执行位） */
function leavesOf(items: readonly WorkItemView[]): WorkItemView[] {
    const out: WorkItemView[] = [];
    for (const item of items) {
        if (item.children === undefined || item.children.length === 0) out.push(item);
        else out.push(...leavesOf(item.children));
    }
    return out;
}

function unitsOf(data: WorkflowStatus): UnitView[] {
    const items = leavesOf(data.items);
    return items.map((unit) => {
        // 整次运行已经终止：没走完的工件跟着显示「已终止」，不再画成「排队」
        // （2026-12-03 用户报「已终止的工作流为啥还在运行」——run 是终态，但工件还亮着排队）
        if (data.status === 'cancelled') {
            const latestCancelled = [...data.stepRuns].filter((stepRun) => stepRun.unitId === unit.id).at(-1);
            const valueCancelled =
                latestCancelled === undefined
                    ? undefined
                    : ((latestCancelled.output as { value?: { verdict?: string } } | null)?.value ?? undefined);
            const doneAlready =
                latestCancelled !== undefined &&
                latestCancelled.status === 'completed' &&
                valueCancelled?.verdict === 'pass' &&
                data.steps.indexOf(latestCancelled.nodeId) === Math.max(0, data.steps.length - 1);
            if (doneAlready) {
                return {
                    id: unit.id,
                    title: unit.title,
                    lane: data.steps.length,
                    state: 'completed' as const,
                    verdict: 'pass' as const,
                };
            }
            return {
                id: unit.id,
                title: unit.title,
                lane: latestCancelled === undefined ? 0 : Math.max(0, data.steps.indexOf(latestCancelled.nodeId)),
                state: 'cancelled' as const,
                verdict: 'unknown' as const,
            };
        }
        const latest = [...data.stepRuns].filter((stepRun) => stepRun.unitId === unit.id).at(-1);
        if (latest === undefined) {
            // 还没开始：画在**第一个逐项栏**（不是 plan 栏）。没有它在 plan 栏「排队」会让人
            // 以为 plan 还没拆完（2026-12-03 截图：plan 刚拆完，w2/w3 却挤在 plan 栏）。
            const firstItemLane = data.scopes.indexOf('item');
            return {
                id: unit.id,
                title: unit.title,
                lane: firstItemLane < 0 ? 0 : firstItemLane,
                state: data.status === 'running' ? 'queued' : 'queued',
                verdict: 'unknown',
            };
        }
        const lane = Math.max(0, data.steps.indexOf(latest.nodeId));
        const value = (latest.output as { value?: { verdict?: string } } | null)?.value;
        const verdict = value?.verdict === 'reject' ? 'reject' : value?.verdict === 'pass' ? 'pass' : 'unknown';
        const state = latest.status === 'running' ? 'running' : latest.status === 'failed' ? 'failed' : 'completed';
        // 走完全部节点 → 进 **Done 虚拟栏**（不是节点，是 UI 投影；2026-12-03 定）
        const finished = state === 'completed' && lane === Math.max(0, data.steps.length - 1) && verdict === 'pass';
        return {
            id: unit.id,
            title: unit.title,
            lane: finished ? data.steps.length : lane,
            state,
            verdict,
            stepRunId: latest.id,
            ...(state === 'failed' && latest.attempts.length > 0
                ? { failReason: latest.attempts.at(-1)?.reason ?? '' }
                : {}),
        };
    });
}

/* ── 坐标（画布坐标，单位 px，**固定 1:1 不缩放**）────────────────────────
   栏宽 264、间距 8；单元宽 256（占满栏）、高 56，纵向排列。 */
const LANE_W = 264;
const CHIP_W = 256;
const CHIP_H = 56;

function laneX(index: number): number {
    return index * (LANE_W + 8);
}

const NODE_TYPES: NodeTypes = {
    lane: LaneNode,
    chip: ChipNode,
};

function buildNodes(
    data: WorkflowStatus,
    actions?: {
        onRetry: (unitId: string) => void;
        onDrop: (unitId: string) => void;
        onDetail: (stepRunId: string) => void;
    },
    flashUnitId?: string | null,
): Node[] {
    const units = unitsOf(data);
    const nodes: Node[] = [];
    // 栏（steps）
    data.steps.forEach((step, index) => {
        // scope / kind 来自**模板快照**（stepDefs），不按位置猜 —— agg 是 run 级，
        // 按 `index === 0` 猜会把它标成 unit（2026-12-02 截图发现）
        const def = data.stepDefs.find((item) => item.id === step);
        // 栏上**只放派生计数**（几个在跑 / 几个排队 / 几个完成），不放栏自己的状态：
        // 一栏可能同时经过多个工件，栏说不了「我在跑」（2026-12-03 用户定）
        const counts: Record<string, number> = {};
        for (const unit of units) {
            if (unit.lane !== index) continue;
            counts[unit.state] = (counts[unit.state] ?? 0) + 1;
        }
        nodes.push({
            id: `lane-${step}`,
            type: 'lane',
            position: { x: laneX(index), y: 0 },
            data: {
                label: step,
                // 段（整批 / 逐项）由服务端按拆合推导，UI 只读
                scope: data.scopes[index] === 'item' ? '逐项' : '整批',
                kind: abilityLabelOf(def?.abilities),
                counts,
            },
            draggable: false,
            selectable: false,
        });
    });
    // Done 虚拟栏（最后一列）：只收走完全部节点的工件；它不是模板节点，不参与调度
    const doneCount = units.filter((unit) => unit.lane >= data.steps.length).length;
    nodes.push({
        id: 'lane-done',
        type: 'lane',
        position: { x: laneX(data.steps.length), y: 0 },
        data: {
            label: 'Done',
            scope: '—',
            kind: '虚拟栏',
            counts: doneCount > 0 ? { done: doneCount } : {},
            virtual: true,
        },
        draggable: false,
        selectable: false,
    });

    // 单元：按 lane 分组，纵向堆叠
    const perLane = new Map<number, number>();
    for (const unit of units) {
        const index = perLane.get(unit.lane) ?? 0;
        perLane.set(unit.lane, index + 1);
        nodes.push({
            id: `chip-${unit.id}`,
            type: 'chip',
            position: { x: laneX(unit.lane) + 4, y: 64 + index * 64 },
            data: {
                label: unit.id,
                title: unit.title,
                state: unit.state,
                verdict: unit.verdict,
                ...(unit.failReason === undefined ? {} : { failReason: unit.failReason }),
                ...(unit.stepRunId === undefined ? {} : { stepRunId: unit.stepRunId }),
                // 就近 UI（2026-12-03 用户）：卡住的操作放在工件卡片上，不用先回顶部横条
                ...(actions === undefined ? {} : { actions }),
                flash: flashUnitId === unit.id,
            },
            draggable: false,
        });
    }
    return nodes;
}

/** 栏节点：虚线框 + 标题 */
function LaneNode({ data }: NodeProps): React.JSX.Element {
    const label = String(data['label'] ?? '');
    const scope = String(data['scope'] ?? '');
    const virtual = data['virtual'] === true;
    return (
        <div
            className={
                virtual
                    ? 'flex h-96 w-64 flex-col gap-2 rounded-lg border-2 border-dashed border-emerald-500/40 bg-emerald-500/5 p-2'
                    : 'flex h-96 w-64 flex-col gap-2 rounded-lg border-2 border-dashed border-border bg-muted/10 p-2'
            }
        >
            <div className="flex items-center gap-1.5 text-xs">
                <span className="size-1.5 rounded-full bg-muted-foreground/50" />
                <span className="font-medium">{label}</span>
                <span className="rounded-full border border-border px-1.5 text-[10px] text-muted-foreground">
                    {String(data['kind'] ?? 'exec')} · {scope}
                </span>
            </div>
            {(() => {
                const counts = data['counts'] as Record<string, number> | undefined;
                if (counts === undefined) return null;
                const parts: string[] = [];
                if ((counts['running'] ?? 0) > 0) parts.push(`${String(counts['running'])} 跑`);
                if ((counts['queued'] ?? 0) > 0) parts.push(`${String(counts['queued'])} 排`);
                if ((counts['failed'] ?? 0) > 0) parts.push(`${String(counts['failed'])} 卡`);
                if ((counts['completed'] ?? 0) > 0) parts.push(`${String(counts['completed'])} 完`);
                if ((counts['cancelled'] ?? 0) > 0) parts.push(`${String(counts['cancelled'])} 终止`);
                return parts.length === 0 ? null : (
                    <div className="font-mono text-[10px] text-muted-foreground">{parts.join(' · ')}</div>
                );
            })()}
        </div>
    );
}

/** 能力 → 一行标签（拆 / 合 / 审批，都没有就是「执行」） */
function abilityLabelOf(abilities: Record<string, unknown> | undefined): string {
    if (abilities === undefined) return '执行';
    const parts: string[] = [];
    if (abilities['split'] === true) parts.push('拆');
    if (abilities['join'] === true) parts.push('合');
    if (abilities['approval'] === true) parts.push('审批');
    return parts.length === 0 ? '执行' : parts.join(' · ');
}

const STATE_STYLE: Record<string, string> = {
    queued: 'border-border bg-muted/20 text-muted-foreground',
    running: 'border-sky-500/50 bg-sky-500/10 text-sky-500',
    completed: 'border-emerald-500/50 bg-emerald-500/10 text-emerald-500',
    failed: 'border-destructive/50 bg-destructive/10 text-destructive',
    cancelled: 'border-border bg-muted/30 text-muted-foreground line-through',
};

/** 单元节点：基本信息直接在盒子里（W1 · 标题 · 状态） */
function ChipNode({ data }: NodeProps): React.JSX.Element {
    const label = String(data['label'] ?? '');
    const title = String(data['title'] ?? '');
    const state = String(data['state'] ?? 'queued');
    const verdict = String(data['verdict'] ?? 'unknown');
    const cls = verdict === 'reject' ? STATE_STYLE['failed'] : (STATE_STYLE[state] ?? STATE_STYLE['queued']);
    const flash = data['flash'] === true;
    const actions = data['actions'] as
        | { onRetry: (unitId: string) => void; onDrop: (unitId: string) => void; onDetail: (stepRunId: string) => void }
        | undefined;
    const stateText =
        state === 'running'
            ? '执行中'
            : state === 'failed'
              ? '失败'
              : state === 'cancelled'
                ? '终止'
                : verdict === 'reject'
                  ? '打回'
                  : state === 'queued'
                    ? '排队'
                    : '完成';
    return (
        <div
            className={`flex h-14 w-64 flex-col justify-between rounded-md border px-2 py-1 transition-shadow ${cls} ${
                flash ? 'animate-pulse ring-2 ring-destructive ring-offset-1' : ''
            }`}
        >
            <div className="flex items-center gap-1">
                <span className="font-mono text-[11px] font-semibold">{label}</span>
                <span className="truncate text-[10px] opacity-80">{title}</span>
            </div>
            <div className="flex items-center gap-1">
                <span className="shrink-0 text-[10px] opacity-90">{stateText}</span>
                {state === 'failed' && typeof data['failReason'] === 'string' && (
                    <span className="truncate text-[10px] opacity-70" title={String(data['failReason'])}>
                        {String(data['failReason'])}
                    </span>
                )}
                {/* 卡住时就地裁决（就近 UI）—— 但按钮放在 **NodeToolbar** 里：
                    React Flow 的节点内容会被画布的指针处理吞掉（mousedown/capture），
                    DOM click 能触发、真实鼠标点击不能（2026-12-03 实测）。
                    NodeToolbar 是官方给的工具条层，独立于画布事件。 */}
                {actions !== undefined && (
                    <NodeToolbar isVisible position={Position.Bottom} offset={4}>
                        <span className="flex items-center gap-1 rounded-md border border-border bg-popover p-1 shadow-sm">
                            {/* 没有执行记录时禁用并说清原因（2026-12-03 用户：「点详情也不弹出详情」）——
                                之前按钮照画但 onClick 里静默跳过，点下去毫无反馈。单线模板从 2026-12-03
                                起也会落记录，所以这只剩「还没跑到这一步」的情形 */}
                            <button
                                type="button"
                                disabled={typeof data['stepRunId'] !== 'string'}
                                title={
                                    typeof data['stepRunId'] === 'string'
                                        ? '看这一步的指令与结论'
                                        : '这一步还没有执行记录'
                                }
                                onClick={() => {
                                    const stepRunId = data['stepRunId'];
                                    if (typeof stepRunId === 'string') actions.onDetail(stepRunId);
                                }}
                                className="rounded border border-border px-1.5 text-[10px] text-muted-foreground hover:bg-accent disabled:opacity-40"
                            >
                                详情
                            </button>
                            {state === 'failed' && (
                                <>
                                    <button
                                        type="button"
                                        onClick={() => actions.onRetry(label)}
                                        className="rounded border border-sky-500/50 px-1.5 text-[10px] text-sky-600 hover:bg-sky-500/10"
                                    >
                                        重试
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => actions.onDrop(label)}
                                        className="rounded border border-border px-1.5 text-[10px] text-muted-foreground hover:bg-accent"
                                    >
                                        丢弃
                                    </button>
                                </>
                            )}
                        </span>
                    </NodeToolbar>
                )}
            </div>
        </div>
    );
}

function useRun(runId: string): RunSnapshot {
    const subscribe = React.useCallback((listener: () => void) => subscribeRun(runId, listener), [runId]);
    const snapshot = React.useCallback(() => getSnapshot(runId), [runId]);
    return React.useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** 状态 → 文字 + 主题色。区域标题栏和图共用这一份，别在别处再写一套 */
const STATUS_STYLE: Record<string, { text: string; tone: string }> = {
    running: { text: '运行中', tone: 'border-sky-500/40 bg-sky-500/10 text-sky-500' },
    paused: { text: '已暂停', tone: 'border-amber-500/40 bg-amber-500/10 text-amber-500' },
    blocked: { text: '卡住（待裁决）', tone: 'border-destructive/40 bg-destructive/10 text-destructive' },
    completed: { text: '已完成', tone: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-500' },
    cancelled: { text: '已终止', tone: 'border-border bg-muted/40 text-muted-foreground' },
};

/**
 * 工作流页的**区域标题栏**（2026-12-03 用户：状态与暂停 / 停止 / 配置挪进 view 标题栏，
 * 现在太占地方）。
 *
 * 它挂在 `area('workflow', { bar })` 上 —— 与对话区的「表面切换 + 房间菜单」同一个位置，
 * 也就是用户说的「view 标题栏」。图与对话两个 view 共享它：运行控制是 run 级的，
 * 在两个 view 里都该点得到。
 */
export function WorkflowAreaBar(): React.JSX.Element | null {
    const address = useAddress();
    const runId = address.page === 'workflow' ? address.id : '';
    const snap = useRun(runId);
    const data = snap.data;
    if (data === null) return null;
    const style = STATUS_STYLE[data.status] ?? { text: data.status, tone: 'border-border bg-muted/40 text-muted-foreground' };
    return (
        <div className="flex items-center gap-1.5 text-xs">
            <span className={`rounded-full border px-2 py-0.5 ${style.tone}`}>{style.text}</span>
            {data.status === 'running' && (
                <button
                    type="button"
                    disabled={snap.busy}
                    onClick={() => act(runId, 'pause')}
                    className="h-6 rounded-md border border-border px-2 text-xs hover:bg-accent disabled:opacity-50"
                >
                    暂停
                </button>
            )}
            {data.status === 'paused' && (
                <button
                    type="button"
                    disabled={snap.busy}
                    onClick={() => act(runId, 'continue')}
                    className="h-6 rounded-md border border-sky-500/40 bg-sky-500/10 px-2 text-xs text-sky-500 hover:bg-sky-500/20 disabled:opacity-50"
                >
                    继续
                </button>
            )}
            {(data.status === 'running' || data.status === 'paused') && (
                <button
                    type="button"
                    disabled={snap.busy}
                    onClick={() => act(runId, 'stop')}
                    className="h-6 rounded-md border border-border px-2 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
                >
                    停止
                </button>
            )}
            <button
                type="button"
                onClick={() => toggleConfig(runId)}
                className={
                    snap.configOpen
                        ? 'h-6 rounded-md border border-border bg-accent px-2 text-xs'
                        : 'h-6 rounded-md border border-border px-2 text-xs hover:bg-accent'
                }
            >
                配置
            </button>
        </div>
    );
}

/**
 * 图 view：盒流主区（React Flow 固定 1:1）+ 卡住 / 待审批横幅 + 两个抽屉。
 *
 * 2026-12-03 起它与对话是两个并列 view（区域 tab 切换），原来那条两行大标题栏没有了：
 * 状态与按钮上了区域标题栏，这里只剩「进度一行」——页面高度让给画布。
 */
export function WorkflowGraphView(): React.JSX.Element {
    const address = useAddress();
    const runId = address.id;
    const snap = useRun(runId);
    const data = snap.data;
    const [detailStepRunId, setDetailStepRunId] = React.useState<string | null>(null);
    /** 画布实例 + 闪烁目标：横幅点一下 → 画布滚到那个工件并闪两下（2026-12-03 用户要的就近 UI） */
    const scrollRef = React.useRef<HTMLDivElement | null>(null);
    const nodesRef = React.useRef<Node[]>([]);
    const [flashUnitId, setFlashUnitId] = React.useState<string | null>(null);

    if (runId === '') {
        return (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                地址里没有 run id（/workflow/&lt;runId&gt;）
            </div>
        );
    }
    if (data === null) {
        return (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                {snap.error === '' ? '读取工作流…' : `读取失败：${snap.error}`}
            </div>
        );
    }

    const pending = data.stepRuns.filter((stepRun) => stepRun.status === 'waiting');
    /**
     * 卡住的记录（有 failed 执行、等人裁决）。
     *
     * 带 `nodeId` 与失败原因：界面必须说清「谁的活、哪一步、为什么错」——
     * 只显示一个「失败」等于什么都没说（2026-12-03 用户：看不出原因）。
     */
    const blockedUnits = data.stepRuns
        .filter((stepRun) => stepRun.status === 'failed' && stepRun.unitId !== null)
        .map((stepRun) => ({
            unitId: stepRun.unitId as string,
            nodeId: stepRun.nodeId,
            reason: stepRun.attempts.at(-1)?.reason ?? '（没有记录失败原因）',
            at: stepRun.updatedAt,
        }));

    /**
     * 定位到某个工件：**滚外层容器** + 让那张卡片闪两下。
     *
     * 不用 `setCenter`（改 React Flow 的 viewport transform）：那是图形编辑器的做法 ——
     * 会改缩放/平移，画布看起来被「撑大」且退不回去（2026-12-03 用户报）。
     * 我们固定 1:1、只滚动，所以节点坐标就是像素坐标，直接 scrollTo 最稳。
     */
    const locate = (unitId: string): void => {
        const target = nodesRef.current.find((node) => node.id === `chip-${unitId}`);
        const container = scrollRef.current;
        if (target !== undefined && container !== null) {
            container.scrollTo({
                left: Math.max(0, target.position.x - 80),
                top: Math.max(0, target.position.y - 40),
                behavior: 'smooth',
            });
        }
        setFlashUnitId(unitId);
        window.setTimeout(() => setFlashUnitId(null), 1800);
    };

    const nodes = buildNodes(
        data,
        {
            onRetry: (unitId) => resolveBlockedRun(runId, unitId, 'retry'),
            onDrop: (unitId) => resolveBlockedRun(runId, unitId, 'drop'),
            onDetail: (stepRunId) => setDetailStepRunId(stepRunId),
        },
        flashUnitId,
    );
    nodesRef.current = nodes;
    const units = unitsOf(data);
    const passed = units.filter((unit) => unit.state === 'completed' && unit.verdict === 'pass').length;
    /** 根工件 = 这次运行对外的那一件事（Done 栏与进度都按它说，2026-12-03 定） */
    const root = data.items[0];

    return (
        <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden p-3">
            {/* 进度一行（不是标题栏：标题与状态在区域栏上） */}
            <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                <span className="truncate">
                    {data.round > 0 ? `第 ${String(data.round)} 轮 · ` : ''}
                    {(() => {
                        if (units.length === 0) return '还没有工作项';
                        const title = root === undefined ? '工作项' : root.title;
                        const short = title.length > 42 ? `${title.slice(0, 42)}…` : title;
                        return `${short} · ${String(passed)}/${String(units.length)} 完成`;
                    })()}
                </span>
                {/* 操作失败（停止/暂停/继续）以前只在「首次读取失败」时显示 —— 页面已有数据时
                    点按钮没反应且没提示（2026-12-03 用户报）。现在常驻在标题下面 */}
                {snap.error !== '' && <span className="truncate text-destructive">{snap.error}</span>}
            </div>

            {blockedUnits.length > 0 && (
                <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs">
                    <span className="font-medium text-destructive">卡住（{String(blockedUnits.length)}）</span>
                    {blockedUnits.map((item) => (
                        <span
                            key={`${item.unitId}-${item.nodeId}`}
                            className="flex items-center gap-1.5 rounded-md border border-destructive/30 bg-background/60 px-2 py-0.5"
                        >
                            <span className="font-mono">
                                {item.unitId} · {item.nodeId}
                            </span>
                            <span className="max-w-[26rem] truncate text-muted-foreground" title={item.reason}>
                                {item.reason}
                            </span>
                            <button
                                type="button"
                                onClick={() => locate(item.unitId)}
                                className="rounded border border-border bg-background/80 px-1.5 text-[11px] hover:bg-accent"
                            >
                                定位
                            </button>
                            {/* 裁决按钮在工件卡片上（就近 UI）—— 横条只负责「带我去看」 */}
                        </span>
                    ))}
                </div>
            )}

            {pending.length > 0 && (
                <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
                    <span className="font-medium text-amber-600">等待审批（{String(pending.length)}）</span>
                    {pending.length > 1 && (
                        <span className="flex items-center gap-1">
                            <button
                                type="button"
                                disabled={snap.busy}
                                onClick={() => approveRun(runId, { verdict: 'pass' })}
                                className="rounded border border-emerald-500/50 bg-emerald-500/10 px-2 py-0.5 text-[11px] text-emerald-600 hover:bg-emerald-500/20 disabled:opacity-50"
                            >
                                全部通过
                            </button>
                            <button
                                type="button"
                                disabled={snap.busy}
                                onClick={() => approveRun(runId, { verdict: 'reject' })}
                                className="rounded border border-destructive/50 bg-destructive/10 px-2 py-0.5 text-[11px] text-destructive hover:bg-destructive/20 disabled:opacity-50"
                            >
                                全部打回
                            </button>
                            <span className="text-muted-foreground">或逐个：</span>
                        </span>
                    )}
                    {pending.map((stepRun) => (
                        <span key={stepRun.id} className="flex items-center gap-1.5 rounded-md border border-amber-500/30 bg-background/60 px-2 py-0.5">
                            <span className="font-mono">
                                {stepRun.unitId ?? '—'} · {stepRun.nodeId}
                            </span>
                            <button
                                type="button"
                                disabled={snap.busy}
                                onClick={() => approveRun(runId, { stepRunId: stepRun.id, verdict: 'pass' })}
                                className="rounded border border-emerald-500/40 px-1.5 text-[11px] text-emerald-600 hover:bg-emerald-500/10 disabled:opacity-50"
                            >
                                通过
                            </button>
                            <button
                                type="button"
                                disabled={snap.busy}
                                onClick={() => approveRun(runId, { stepRunId: stepRun.id, verdict: 'reject' })}
                                className="rounded border border-destructive/40 px-1.5 text-[11px] text-destructive hover:bg-destructive/10 disabled:opacity-50"
                            >
                                打回
                            </button>
                        </span>
                    ))}
                </div>
            )}

            <div className="flex min-h-0 flex-1 gap-3">
                {/* 盒流主区（React Flow，固定 1:1） */}
                <div
                    ref={scrollRef}
                    className="min-h-0 flex-1 overflow-auto rounded-lg border border-border bg-card"
                >
                    <div className="h-full" style={{ width: (data.steps.length + 1) * (LANE_W + 8) }}>
                        <ReactFlow
                            className="h-full w-full"
                            // React Flow v12 用 `light-dark()` 决定画布底色，而我们的主题是 class 驱动
                            // （`.dark`），没声明 color-scheme 时它恒取暗色 —— 亮色主题下会露出一块黑。
                            // 用主题变量覆盖它的默认值（2026-12-02 用户报「工作流页暗、聊天页亮」）
                            style={
                                {
                                    background: 'var(--background, transparent)',
                                    '--xy-background-color': 'var(--background, transparent)',
                                } as React.CSSProperties
                            }
                            nodes={nodes}
                            edges={[]}
                            nodeTypes={NODE_TYPES}
                            fitView={false}
                            defaultViewport={{ x: 8, y: 8, zoom: 1 }}
                            minZoom={1}
                            maxZoom={1}
                            zoomOnScroll={false}
                            zoomOnPinch={false}
                            zoomOnDoubleClick={false}
                            panOnDrag={false}
                            preventScrolling={false}
                            proOptions={{ hideAttribution: true }}
                            nodesDraggable={false}
                            nodesConnectable={false}
                            elementsSelectable={false}
                        >
                            <Background gap={16} size={1} />
                        </ReactFlow>
                    </div>
                </div>
                {snap.configOpen && <ConfigDrawer data={data} />}
                {detailStepRunId !== null && (
                    <StepRunDrawer
                        stepRun={data.stepRuns.find((stepRun) => stepRun.id === detailStepRunId)}
                        onClose={() => setDetailStepRunId(null)}
                    />
                )}
            </div>
        </div>
    );
}

/**
 * 对话 view（2026-12-03 拆出来）：这个 run 的 room，复用聊天面。
 *
 * 只依赖 `roomId` —— 状态由 workflowRun 单例给，不用为了拿 roomId 而画整张图。
 */
export function WorkflowChatView(): React.JSX.Element {
    const address = useAddress();
    const runId = address.id;
    const snap = useRun(runId);
    const roomId = snap.data?.roomId ?? null;
    if (snap.data === null) {
        return (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                {snap.error === '' ? '读取工作流…' : `读取失败：${snap.error}`}
            </div>
        );
    }
    if (roomId === null) {
        return (
            <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
                这个运行还没有房间
            </div>
        );
    }
    /*
     * 高度必须**显式 100%**（`.wb-chat`），不能用 `flex-1`：这个 view 的父级是
     * `.wb-area-body`（block，`overflow: auto`），flex 子项拿不到高度 —— 消息区于是
     * 被内容撑开，滚动条长在区域体上，而滚轮落在内部的消息滚动区上。
     * 表现就是「有滚动条，但鼠标/触控板滚不动」（2026-12-03 用户报）。
     * 任务页的对话用的是同一个类（见 pages.tsx 的 ChatBody），所以那条路一直正常。
     */
    return (
        <div className="wb-chat flex flex-col">
            <ShadcnSurface targetId={roomId} />
        </div>
    );
}

function StepRunDrawer({
    stepRun,
    onClose,
}: {
    stepRun: WorkflowStatus['stepRuns'][number] | undefined;
    onClose: () => void;
}): React.JSX.Element {
    if (stepRun === undefined) {
        return (
            <aside className="w-96 shrink-0 overflow-auto rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground">
                找不到这条执行记录
                <button type="button" onClick={onClose} className="ml-2 underline">
                    关闭
                </button>
            </aside>
        );
    }
    const verdict = (stepRun.output as { value?: { verdict?: string; reason?: string } } | null)?.value;
    const seconds =
        stepRun.finishedAt === null ? null : Math.max(0, Math.round((stepRun.finishedAt - stepRun.createdAt) / 1000));
    return (
        <aside className="flex w-96 shrink-0 flex-col overflow-auto rounded-lg border border-border bg-card">
            <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                <span className="font-mono text-xs font-semibold">
                    {stepRun.unitId ?? 'run'} · {stepRun.nodeId}
                </span>
                <span className="rounded-full border border-border px-1.5 text-[10px] text-muted-foreground">
                    {stepRun.status}
                </span>
                {seconds !== null && (
                    <span className="text-[11px] text-muted-foreground">{String(seconds)}s</span>
                )}
                <button type="button" onClick={onClose} className="ml-auto text-muted-foreground hover:text-foreground">
                    ×
                </button>
            </div>
            <div className="space-y-3 p-3 text-xs">
                <section>
                    <div className="mb-1 font-medium text-muted-foreground">发给它的指令</div>
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap rounded-md bg-muted/40 p-2 text-[11px] leading-relaxed">
                        {stepRun.input ?? '（没有记录输入快照）'}
                    </pre>
                </section>
                <section>
                    <div className="mb-1 font-medium text-muted-foreground">它的结论</div>
                    {verdict === undefined ? (
                        <div className="text-muted-foreground">（还没有结论）</div>
                    ) : (
                        <div className="rounded-md border border-border p-2">
                            <span
                                className={
                                    verdict.verdict === 'pass'
                                        ? 'font-mono text-emerald-600'
                                        : 'font-mono text-destructive'
                                }
                            >
                                {verdict.verdict ?? '—'}
                            </span>
                            {verdict.reason !== undefined && (
                                <div className="mt-1 whitespace-pre-wrap text-[11px] text-muted-foreground">
                                    {verdict.reason}
                                </div>
                            )}
                        </div>
                    )}
                </section>
                {stepRun.attempts.length > 0 && (
                    <section>
                        <div className="mb-1 font-medium text-muted-foreground">执行史（{String(stepRun.attempts.length)}）</div>
                        <ul className="space-y-1">
                            {stepRun.attempts.map((attempt, index) => (
                                <li key={`${String(attempt.at)}-${String(index)}`} className="rounded-md bg-muted/40 p-2 text-[11px]">
                                    <span className="font-mono text-muted-foreground">
                                        {new Date(attempt.at).toLocaleTimeString('zh-CN')}
                                    </span>
                                    <div>{attempt.reason ?? '（无说明）'}</div>
                                </li>
                            ))}
                        </ul>
                    </section>
                )}
            </div>
        </aside>
    );
}

/** 工作流配置抽屉：本次实例**快照**用的模板（改模板不影响已跑的实例） */
function ConfigDrawer({ data }: { data: WorkflowStatus }): React.JSX.Element {
    return (
        <aside className="flex w-80 shrink-0 flex-col overflow-auto rounded-lg border border-border bg-card">
            <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                <span className="text-xs font-semibold">工作流配置</span>
                <span className="font-mono text-[11px] text-muted-foreground">{data.templateId}</span>
            </div>
            <div className="space-y-2 p-3">
                {data.stepDefs.map((step) => (
                    <div key={step.id} className="rounded-md border border-border bg-background/40 p-2">
                        <div className="flex items-center gap-1.5 text-xs">
                            <span className="font-mono font-semibold">{step.id}</span>
                            <span className="rounded-full border border-sky-500/40 px-1.5 text-[10px] text-sky-500">
                                {abilityLabelOf(step.abilities)}
                            </span>
                            <span className="rounded-full border border-border px-1.5 text-[10px] text-muted-foreground">
                                {data.scopes.findIndex((scope, i) => data.stepDefs[i]?.id === step.id && scope === 'item') >= 0
                                    ? '逐项'
                                    : '整批'}
                            </span>
                        </div>
                        <div className="mt-1 text-[11px] leading-relaxed text-muted-foreground">{step.instruction}</div>
                    </div>
                ))}
            </div>
        </aside>
    );
}
