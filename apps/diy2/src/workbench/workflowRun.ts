// workflowRun.ts —— 一次运行的**状态单例**（按 runId），给工作流页的各个 view 共用。
//
// 为什么不做成「每个 view 自己 useState + 自己 setInterval」：工作流页 2026-12-03 起拆成
// 两个 view（图 / 对话）+ 区域标题栏上的控制条，三处都要读同一份 `workflow.status`。
// 各自轮询 = 同一秒里发三次请求、三份可能不一致的快照 —— 这正是「一个数据一份真源」
// 要避免的事。所以轮询与操作都收在这一层，view 只订阅。
//
// 形态照 entity-chat 的模块级 store（`get / subscribe / 引用计数`）：最后一个订阅者走掉
// 就停表，回到页面时立刻拉一次。

import { diy2 } from '@diy-agent/entity-chat';

/** `workflow.status` 的返回形状（server: apps/diy2/server/workflow.ts 的 status） */
export interface WorkflowStatus {
    readonly runId: string;
    readonly roomId: string | null;
    readonly status: string;
    readonly cursor: string | null;
    readonly round: number;
    readonly steps: readonly string[];
    /** 步骤定义（配置抽屉用：instruction / kind / scope） */
    readonly stepDefs: readonly { id: string; instruction: string; abilities?: Record<string, unknown> }[];
    /** 每步在整批段还是逐项段（服务端按拆合推导，不让 UI 猜） */
    readonly scopes: readonly ('batch' | 'item')[];
    readonly templateId: string;
    readonly index: number;
    /** 工作项树（2026-12-02：启动即有根项，plan 拆出来的挂成 children；叶子才可执行） */
    readonly items: readonly WorkItemView[];
    readonly stepRuns: readonly {
        id: string;
        nodeId: string;
        unitId: string | null;
        status: string;
        output: unknown;
        /** 执行史（失败原因在这里：谁、哪一步、为什么） */
        attempts: readonly { at: number; reason: string }[];
        /** prompt 快照（点卡片看详情时直接用） */
        input: string | null;
        /** 收尾时间；null = 还没结束 */
        finishedAt: number | null;
        /** 开始时间（耗时 = finishedAt - createdAt） */
        createdAt: number;
        updatedAt: number;
    }[];
}

export interface WorkItemView {
    readonly id: string;
    readonly title: string;
    readonly instruction: string;
    readonly children?: readonly WorkItemView[];
    readonly dropped?: boolean;
}

export interface RunSnapshot {
    data: WorkflowStatus | null;
    error: string;
    /** 操作（暂停/继续/停止/审批）进行中：按钮置灰，避免连点 */
    busy: boolean;
    /**
     * 配置抽屉开着没有 —— 开关在区域标题栏（`WorkflowAreaBar`），抽屉画在图 view 里。
     * 两处不是一个组件，所以这个状态也得放这里（否则按钮点了抽屉不出现）。
     */
    configOpen: boolean;
}

const EMPTY: RunSnapshot = { data: null, error: '', busy: false, configOpen: false };

interface Entry {
    snapshot: RunSnapshot;
    listeners: Set<() => void>;
    timer: ReturnType<typeof setInterval> | null;
}

const entries = new Map<string, Entry>();

function entryOf(runId: string): Entry {
    const existing = entries.get(runId);
    if (existing !== undefined) return existing;
    const created: Entry = { snapshot: EMPTY, listeners: new Set(), timer: null };
    entries.set(runId, created);
    return created;
}

function emit(runId: string, next: Partial<RunSnapshot>): void {
    const entry = entryOf(runId);
    entry.snapshot = { ...entry.snapshot, ...next };
    for (const listener of entry.listeners) listener();
}

/** 拉一次（错误不清掉已有 data：一次抖动不该让页面变回「读取中」） */
export function reload(runId: string): void {
    if (runId === '') return;
    void diy2.workflow
        .status(runId)
        .then((result) => {
            if (result === null) {
                emit(runId, { data: null, error: '这个工作流实例不存在（可能已被清理）' });
                return;
            }
            emit(runId, { data: result as WorkflowStatus, error: '' });
        })
        .catch((reason: unknown) => {
            emit(runId, { error: reason instanceof Error ? reason.message : String(reason) });
        });
}

/** 人点的操作：成功后立刻重拉（不干等 3 秒轮询） */
export function act(runId: string, kind: 'pause' | 'continue' | 'stop'): void {
    if (entryOf(runId).snapshot.busy) return;
    emit(runId, { busy: true });
    void diy2.workflow[kind](runId)
        .then(() => {
            emit(runId, { error: '' });
            reload(runId);
        })
        .catch((reason: unknown) => {
            emit(runId, { error: reason instanceof Error ? reason.message : String(reason) });
        })
        .finally(() => {
            emit(runId, { busy: false });
        });
}

/** 审批 / 批量审批：同样走这里，让所有 view 一起刷新 */
export function approve(
    runId: string,
    input: { stepRunId: string; verdict: 'pass' | 'reject' } | { verdict: 'pass' | 'reject' },
): void {
    if (entryOf(runId).snapshot.busy) return;
    emit(runId, { busy: true });
    const call =
        'stepRunId' in input
            ? diy2.workflow.approve({ runId, stepRunId: input.stepRunId, verdict: input.verdict })
            : diy2.workflow.approveBatch({ runId, verdict: input.verdict });
    void call
        .then(() => {
            emit(runId, { error: '' });
            reload(runId);
        })
        .catch((reason: unknown) => {
            emit(runId, { error: reason instanceof Error ? reason.message : String(reason) });
        })
        .finally(() => {
            emit(runId, { busy: false });
        });
}

/** 卡住的工作项：重试 / 丢弃（裁决按钮长在工件卡片上） */
export function resolveBlocked(runId: string, unitId: string, action: 'retry' | 'drop'): void {
    emit(runId, { busy: true });
    void diy2.workflow
        .resolveBlocked({ runId, unitId, action })
        .then(() => {
            emit(runId, { error: '' });
            reload(runId);
        })
        .catch((reason: unknown) => {
            emit(runId, { error: reason instanceof Error ? reason.message : String(reason) });
        })
        .finally(() => {
            emit(runId, { busy: false });
        });
}

/** 配置抽屉开关（区域标题栏的「配置」按钮调它） */
export function toggleConfig(runId: string): void {
    emit(runId, { configOpen: !entryOf(runId).snapshot.configOpen });
}

export function getSnapshot(runId: string): RunSnapshot {
    return entries.get(runId)?.snapshot ?? EMPTY;
}

/**
 * 订阅一次运行：首个订阅者开表（立刻拉一次 + 3 秒轮询），最后一个走掉就停表。
 */
export function subscribe(runId: string, listener: () => void): () => void {
    const entry = entryOf(runId);
    entry.listeners.add(listener);
    if (entry.timer === null && runId !== '') {
        reload(runId);
        entry.timer = setInterval(() => {
            reload(runId);
        }, 3000);
    }
    return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size === 0 && entry.timer !== null) {
            clearInterval(entry.timer);
            entry.timer = null;
        }
    };
}

/** 一条「卡住」：某个 (单元, 节点) 的最新一次执行失败了，等人裁决 */
export interface BlockedItem {
    unitId: string;
    nodeId: string;
    reason: string;
    at: number;
}

/**
 * 「卡住」= **未结的失败**（2026-12-03）。唯一判据，UI 各处都读它。
 *
 * 为什么返回数组而不是让界面自己 filter：这份判据已经被写错过一次 ——
 * 界面直接 `stepRuns.filter(status === 'failed')`，而 stepRuns 是 append-only 历史，
 * 一条超时失败的记录永远躺着，于是 run 已经 completed、卡片显示「已完成」，
 * 横幅却还挂着「卡住（1）w1 · review 超时」。
 *
 * 规则（与卡片同源）：
 *   · 同一个 (单元, 节点) 只看**最新一条**（按 createdAt）—— 后续重试成功即视为已解决；
 *   · run 已经是终态（completed / cancelled）→ 一条都不算（终态之后失败只是历史）。
 */
export function blockedOf(data: WorkflowStatus): BlockedItem[] {
    if (data.status === 'completed' || data.status === 'cancelled') return [];
    const latest = new Map<string, (typeof data.stepRuns)[number]>();
    for (const stepRun of [...data.stepRuns].sort((left, right) => left.createdAt - right.createdAt)) {
        if (stepRun.unitId === null) continue;
        latest.set(`${stepRun.unitId}\u0000${stepRun.nodeId}`, stepRun);
    }
    return [...latest.values()]
        .filter((stepRun) => stepRun.status === 'failed')
        .map((stepRun) => ({
            unitId: stepRun.unitId as string,
            nodeId: stepRun.nodeId,
            reason: stepRun.attempts.at(-1)?.reason ?? '（没有记录失败原因）',
            at: stepRun.updatedAt,
        }));
}
