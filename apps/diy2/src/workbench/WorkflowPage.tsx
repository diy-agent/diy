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

import {
    ModelChip,
    ShadcnSurface,
    contextWindowLabel,
    conversationOf,
    diy2,
    useAddress,
    useBotRows,
    useBots,
    useProviders,
} from '@diy-agent/entity-chat';
import { Badge } from '@diy-agent/ui-shadcn';

import { progressLabel, progressOf } from './workflowProgress';
import { BotParamsCard } from './BotParamsCard';
import { WorkflowNodesRail } from './WorkflowNodesRail';
import { useBotCosts } from './WorkflowBotsBar';
import {
    acceptNeed,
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


/*
 * 单元状态不在这里算（2026-12-03 用户：状态只由 server 管，UI 不派生）。
 * `data.snapshot.units` 由 server 的 `snapshotOf()` 算好，本文件只渲染。
 */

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
    const units = data.snapshot.units;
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
                kind: abilityLabelOf(def?.abilities),
                counts,
            },
            draggable: false,
            selectable: false,
        });
    });
    // Done 虚拟栏（最后一列）：只收走完全部节点的工件；它不是模板节点，不参与调度
    // 计数与区域标题栏的进度徽标同源（`progressOf`），不再各数一遍
    const { done: doneCount } = progressOf(data.steps, units);
    nodes.push({
        id: 'lane-done',
        type: 'lane',
        position: { x: laneX(data.steps.length), y: 0 },
        data: {
            label: 'Done',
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
                // 服务哪几条需求（需求批次模型：工作项只是零件，需求才是验收对象）
                covers: data.items.find((item) => item.id === unit.id)?.covers ?? [],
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
                    {String(data['kind'] ?? 'exec')}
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

/** 能力 → 一行标签（审批；没有就是「执行」） */
function abilityLabelOf(abilities: Record<string, unknown> | undefined): string {
    if (abilities === undefined) return '执行';
    return abilities['approval'] === true ? '审批' : '执行';
}

/** 需求状态 → 色点 / 文字（与工作项状态分开：需求是验收对象，工作项是零件） */
const NEED_STYLE: Record<string, { dot: string; text: string; label: string }> = {
    open: { dot: 'bg-muted-foreground/40', text: 'text-muted-foreground', label: '未开始' },
    doing: { dot: 'bg-sky-500', text: 'text-sky-500', label: '在做' },
    met: { dot: 'bg-emerald-500', text: 'text-emerald-600', label: '已满足' },
    rejected: { dot: 'bg-destructive', text: 'text-destructive', label: '打回' },
    dropped: { dot: 'bg-muted-foreground/30', text: 'text-muted-foreground', label: '已放弃' },
};

/** 工作项状态 → 短文字（需求行里显示「w1·完成」） */
const STATE_TEXT: Record<string, string> = {
    queued: '排队',
    running: '在做',
    completed: '完成',
    failed: '失败',
    cancelled: '终止',
};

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
                {Array.isArray(data['covers']) && (data['covers'] as string[]).length > 0 && (
                    <span className="shrink-0 rounded border border-border/60 px-1 font-mono text-xs opacity-70">
                        {(data['covers'] as string[]).join(',')}
                    </span>
                )}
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
    awaiting: { text: '待人验收', tone: 'border-amber-500/40 bg-amber-500/10 text-amber-600' },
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
    // 进度（已完成/总数，形式如 3/5）：直接读 run 状态里已有的 `snapshot.units` + `steps`，
    // 不新造接口；判据只有一份（`progressOf`）。放区域标题栏而不是画布里 ——
    // 图与对话两个 view 都看得到，一眼就知道跑到哪了。
    // 还没有工作项时写「工作项 0」：数字不该整块消失（人会以为这块没做）
    const progress = progressOf(data.steps, data.snapshot.units);
    return (
        <div className="flex items-center gap-1.5 text-xs">
            <span className={`rounded-full border px-2 py-0.5 ${style.tone}`}>{style.text}</span>
            <Badge
                variant="outline"
                className="shrink-0 font-normal tabular-nums"
                title="已完成 / 工作项总数（取自这次运行的工作项，走完全部步骤才算完成）"
            >
                {progressLabel(progress)}
            </Badge>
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
    /** 卡住的记录 = 未结的失败（判据在 workflowRun.ts 的 blockedOf，界面不自己 filter） */
    const blockedUnits = data.snapshot.blocked;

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
    const units = data.snapshot.units;
    /** 进度与标题栏徽标同一个数（`progressOf` 是唯一判据） */
    const { done, total } = progressOf(data.steps, units);

    return (
        <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden p-3">
            {/* 进度一行（不是标题栏：标题与状态在区域栏上） */}
            <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                <span className="truncate">
                    {data.round > 0 ? `第 ${String(data.round)} 轮 · ` : ''}
                    {/* 行首是 **run 自己的标题**，不是第一个工作项的标题：2026-12-04 起工作项平铺
                        （没有「根工件」），拿 items[0] 当 run 名会让「加总数显示 · 0/3 完成」读成
                        「那一项 0/3」。总数仍只来自 `snapshot.units.length`（`progressOf`）。 */}
                    {(() => {
                        if (total === 0) return '还没有工作项';
                        const title = data.title === '' ? '工作项' : data.title;
                        const short = title.length > 42 ? `${title.slice(0, 42)}…` : title;
                        return `${short} · ${String(done)}/${String(total)} 完成`;
                    })()}
                </span>
                {/* 操作失败（停止/暂停/继续）以前只在「首次读取失败」时显示 —— 页面已有数据时
                    点按钮没反应且没提示（2026-12-03 用户报）。现在常驻在标题下面 */}
                {snap.error !== '' && <span className="truncate text-destructive">{snap.error}</span>}
            </div>

            {/* 需求清单（需求批次主视图，2026-12-04）：人第一眼看「要满足什么、做到哪」 */}
            {data.brief !== null && data.snapshot.requirements.length > 0 && (
                <div className="shrink-0 rounded-lg border border-border bg-card px-3 py-2 text-xs">
                    <div className="mb-1 flex items-center gap-2">
                        <span className="font-medium">
                            需求清单（
                            {String(data.snapshot.requirements.filter((need) => need.state === 'met').length)}/
                            {String(data.snapshot.requirements.filter((need) => need.state !== 'dropped').length)}）
                        </span>
                        <span className="truncate text-muted-foreground">{data.brief.objective}</span>
                    </div>
                    <ul className="space-y-1">
                        {data.snapshot.requirements.map((need) => {
                            const style = NEED_STYLE[need.state] ?? NEED_STYLE['open'];
                            const verdict = need.verdict;
                            return (
                                <li key={need.id} className="flex flex-wrap items-center gap-1.5">
                                    <span className={`size-1.5 shrink-0 rounded-full ${style.dot}`} />
                                    <span className="font-mono text-xs text-muted-foreground">{need.id}</span>
                                    <span className={need.state === 'dropped' ? 'line-through opacity-60' : ''}>
                                        {need.title}
                                    </span>
                                    <span className="truncate text-xs text-muted-foreground">
                                        验收：{need.accept}
                                    </span>
                                    {need.coveredBy.length > 0 && (
                                        <span className="rounded border border-border/60 px-1 text-xs text-muted-foreground">
                                            {need.coveredBy.map((entry) => `${entry.unitId}·${STATE_TEXT[entry.state] ?? entry.state}`).join(' / ')}
                                        </span>
                                    )}
                                    <span className={`ml-auto text-xs ${style.text}`}>{style.label}</span>
                                    {verdict !== undefined && (
                                        <span className="text-xs text-muted-foreground">已{verdict === 'pass' ? '通过' : '打回'}</span>
                                    )}
                                    {data.status === 'awaiting' && need.state === 'met' && verdict === undefined && (
                                        <span className="flex items-center gap-1">
                                            <button
                                                type="button"
                                                disabled={snap.busy}
                                                onClick={() => acceptNeed(runId, { needId: need.id, verdict: 'pass' })}
                                                className="rounded border border-emerald-500/50 px-1.5 text-xs text-emerald-600 hover:bg-emerald-500/10 disabled:opacity-50"
                                            >
                                                通过
                                            </button>
                                            <button
                                                type="button"
                                                disabled={snap.busy}
                                                onClick={() => acceptNeed(runId, { needId: need.id, verdict: 'reject' })}
                                                className="rounded border border-destructive/50 px-1.5 text-xs text-destructive hover:bg-destructive/10 disabled:opacity-50"
                                            >
                                                打回
                                            </button>
                                        </span>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                </div>
            )}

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
    return <WorkflowChatBody data={snap.data} roomId={roomId} />;
}

/**
 * 对话 view 的主体：**左栏节点栈 + 右栏 chat**（2026-12-04 设计 D）。
 *
 * 为什么左栏按节点：这个页面要回答「每条产线上排了哪些活、谁在做」——
 * 那是「节点 × 工作项」，不是「bot」。
 * 点小卡 = 滚到右栏那条工作项的当前轮次：消息带 `workflow.unitId / nodeId` 元信息，
 * 所以能在 items 里反查到具体那条，不用猜「该滚到哪」。
 */
function WorkflowChatBody({
    data,
    roomId,
}: {
    data: WorkflowStatus;
    roomId: string;
}): React.JSX.Element {
    const conversation = React.useMemo(() => conversationOf(roomId), [roomId]);
    const state = React.useSyncExternalStore(conversation.subscribe, conversation.get, conversation.get);
    const [locate, setLocate] = React.useState<{ itemId: string; seq: number } | null>(null);
    const seq = React.useRef(0);

    /**
     * 点执行记录 → 滚到聊天里**那一条**。
     *
     * 先按 `stepRunId` 精确找（消息的 workflow meta 带着它，打回重跑也分得清）；
     * 老消息没有 stepRunId 时退回 (unitId, nodeId) 的最新一条 —— 至少能落到那一步。
     */
    const focusRecord = React.useCallback(
        (record: { stepRunId: string; unitId: string; nodeId: string }) => {
            const items = [...state.items].reverse();
            const hit =
                items.find((item) => item.workflow?.stepRunId === record.stepRunId) ??
                items.find(
                    (item) =>
                        item.workflow?.unitId === record.unitId && item.workflow?.nodeId === record.nodeId,
                );
            if (hit === undefined) return;
            seq.current += 1;
            setLocate({ itemId: hit.id, seq: seq.current });
        },
        [state.items],
    );

    return (
        <div className="wb-chat flex">
            <WorkflowNodesRail data={data} onFocusRecord={focusRecord} />
            <div className="flex min-w-0 flex-1 flex-col">
                <ShadcnSurface
                    targetId={roomId}
                    locate={locate ?? undefined}
                    composerAbove={<BotParamsCard roomId={roomId} stepBots={data.stepBots} />}
                />
            </div>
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

/**
 * 工作流配置抽屉：本次实例**快照**用的模板（改模板不影响已跑的实例）。
 *
 * 2026-12-04 用户：工作流是多 bot，参数要**每个 bot 单独列**（模型 / 上下文窗口 / 花费），
 * 不能像单 bot 的任务房那样都塞进输入框底栏。头像与模型 chip 复用会话面那份；
 * 改模型的入口留给下一步（这里的 chip 是只读的）。
 */
function ConfigDrawer({ data }: { data: WorkflowStatus }): React.JSX.Element {
    const bots = useBots();
    const { rows } = useBotRows(true);
    const providers = useProviders();
    const costs = useBotCosts();
    return (
        <aside className="flex w-80 shrink-0 flex-col overflow-auto rounded-lg border border-border bg-card">
            <div className="flex items-center gap-2 border-b border-border px-3 py-2">
                <span className="text-xs font-semibold">工作流配置</span>
                <span className="font-mono text-xs text-muted-foreground">{data.templateId}</span>
            </div>
            <div className="space-y-2 p-3">
                {data.stepDefs.map((step) => {
                    const botId = data.stepBots[step.id] ?? '';
                    // 优先读 BotRow（带实例级覆盖）；shell.bots 只有 profile 的模型
                    const modelKey =
                        rows.find((row) => row.botId === botId)?.modelKey ?? bots[botId]?.modelKey ?? '';
                    const cost = costs.get(botId);
                    return (
                        <div key={step.id} className="rounded-md border border-border bg-background/40 p-2">
                            <div className="flex items-center gap-1.5 text-xs">
                                <span className="font-mono font-semibold">{step.id}</span>
                                <span className="rounded-full border border-sky-500/40 px-1.5 text-xs text-sky-500">
                                    {abilityLabelOf(step.abilities)}
                                </span>
                            </div>
                            {/* 这个步骤的 bot 参数：模型 / 上下文窗口 / 已花 */}
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <ModelChip value={modelKey} readonly />
                                <span className="text-xs text-muted-foreground">
                                    {modelKey === '' ? '默认模型' : contextWindowLabel(providers, modelKey)}
                                </span>
                                {cost !== undefined && (
                                    <span className="ml-auto text-xs text-muted-foreground">${cost.toFixed(4)}</span>
                                )}
                            </div>
                            <div className="mt-1 text-xs leading-relaxed text-muted-foreground">{step.instruction}</div>
                        </div>
                    );
                })}
            </div>
        </aside>
    );
}
