// workflow-state.ts —— 工作流**状态的唯一派生入口**（2026-12-03 用户：状态收到工作流抽象里，
// 只由 core server 管理，UI 不要再派生状态）。
//
// 为什么要有这个文件：同一个事实（「这一步做完没有」）以前有 4 个读法 ——
// 卡片读「该单元最后一条」、横幅读「stepRuns 里有没有 failed」、计数自己数一遍、
// 后端调度又 filter 一次。修一只好一只，剩下三个继续错。现在：
//
//   step_runs（append-only 历史） + run（主状态） ──snapshotOf()──▶ 界面要的一切
//
// UI 只渲染它的输出，不再 import 任何 filter 规则；后端推进也从同一份 units 读
// 「下一步该跑谁」。规则只有一份，测试只钉一处。

/** 一个工作项在界面上的样子（派生结果，不是存储） */
export interface UnitState {
    readonly id: string;
    readonly title: string;
    /** 所在节点下标；`steps.length` = 已进 Done 虚拟栏 */
    readonly lane: number;
    readonly state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
    readonly verdict: 'pass' | 'reject' | 'unknown';
    /** 失败原因（谁、哪一步、为什么）—— 卡片上直接说 */
    readonly failReason?: string;
    /** 最近一次执行的 id（点开看详情） */
    readonly stepRunId?: string;
}

/** 一条「卡住」：某 (单元, 节点) 的最新一次执行失败了，等人裁决 */
export interface BlockedItem {
    readonly unitId: string;
    readonly nodeId: string;
    readonly reason: string;
    readonly at: number;
}

/** 一次运行在某一刻的**全部界面状态** */
export interface RunSnapshot {
    readonly phase: 'running' | 'paused' | 'blocked' | 'completed' | 'cancelled';
    readonly units: readonly UnitState[];
    /** 未结的失败（已终态时恒为空） */
    readonly blocked: readonly BlockedItem[];
    /** 当前在跑/等的 (节点, 单元)；没有就是 null */
    readonly current: { readonly nodeId: string; readonly unitId: string | null } | null;
}

/** 参与派生的执行记录形状（与 StepRun 同形，独立声明避免 server 依赖 entity-runtime 内部类型） */
export interface StepRunLike {
    readonly id: string;
    readonly nodeId: string;
    readonly unitId: string | null;
    readonly status: string;
    readonly output: unknown;
    readonly attempts: readonly { at: number; reason?: string }[];
    readonly createdAt: number;
}

export interface WorkItemLike {
    readonly id: string;
    readonly title: string;
    readonly children?: readonly WorkItemLike[];
}

/** 叶子 = 可执行的项（父项只是分组，不占执行位） */
export function leavesOf(items: readonly WorkItemLike[]): WorkItemLike[] {
    const out: WorkItemLike[] = [];
    for (const item of items) {
        if (item.children === undefined || item.children.length === 0) out.push(item);
        else out.push(...leavesOf(item.children));
    }
    return out;
}

function verdictOf(stepRun: StepRunLike | undefined): 'pass' | 'reject' | 'unknown' {
    if (stepRun === undefined) return 'unknown';
    const value = (stepRun.output as { value?: { verdict?: string } } | null)?.value;
    if (value?.verdict === 'reject') return 'reject';
    if (value?.verdict === 'pass') return 'pass';
    return 'unknown';
}

/** 该单元的执行记录，按时间升序 */
function runsOfUnit(stepRuns: readonly StepRunLike[], unitId: string): StepRunLike[] {
    return [...stepRuns].filter((stepRun) => stepRun.unitId === unitId).sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * 把「历史记录 + run 主状态」折成界面要的一份快照。
 *
 * 判据全部写在这里（不再散落 UI）：
 *   · 单元的展示状态 = 该单元**最后一条**执行（任何节点）—— 与卡片同源；
 *   · 卡住 = 同一 (单元, 节点) 的**最新一条**是 failed，且 run 不是终态；
 *   · run 终态（completed / cancelled）之后，失败只算历史，不再点亮任何横幅。
 */
export function snapshotOf(input: {
    status: string;
    steps: readonly string[];
    scopes: readonly ('batch' | 'item')[];
    items: readonly WorkItemLike[];
    stepRuns: readonly StepRunLike[];
}): RunSnapshot {
    const { status, steps, scopes, stepRuns } = input;
    const phase: RunSnapshot['phase'] =
        status === 'paused' || status === 'blocked' || status === 'completed' || status === 'cancelled'
            ? status
            : 'running';
    const terminal = status === 'completed' || status === 'cancelled';

    const units = leavesOf(input.items).map((unit): UnitState => {
        const own = runsOfUnit(stepRuns, unit.id);
        const latest = own.at(-1);

        // 整次运行已终止：没走完的工件跟着显示「已终止」，不再画成「排队」
        if (status === 'cancelled') {
            const verdict = verdictOf(latest);
            const doneAlready =
                latest !== undefined &&
                latest.status === 'completed' &&
                verdict === 'pass' &&
                steps.indexOf(latest.nodeId) === Math.max(0, steps.length - 1);
            if (doneAlready) {
                return { id: unit.id, title: unit.title, lane: steps.length, state: 'completed', verdict: 'pass' };
            }
            return {
                id: unit.id,
                title: unit.title,
                lane: latest === undefined ? 0 : Math.max(0, steps.indexOf(latest.nodeId)),
                state: 'cancelled',
                verdict: 'unknown',
            };
        }

        if (latest === undefined) {
            // 还没开始：画在**第一个逐项栏**（不是 plan 栏）—— 否则看起来像 plan 还没拆完
            const firstItemLane = scopes.indexOf('item');
            return {
                id: unit.id,
                title: unit.title,
                lane: firstItemLane < 0 ? 0 : firstItemLane,
                state: 'queued',
                verdict: 'unknown',
            };
        }

        const lane = Math.max(0, steps.indexOf(latest.nodeId));
        const verdict = verdictOf(latest);
        const state =
            latest.status === 'running' ? 'running' : latest.status === 'failed' ? 'failed' : 'completed';
        /*
         * 进 Done 虚拟栏 = **这个单元在所有「逐项节点」上都通过了**（2026-12-03 修）。
         *
         * 旧判据是「lane === steps.length - 1」——那是**最后一个节点**的下标，而最后一个节点
         * 常常是 run 级的汇总（agg，`unitId = null`）：单元永远不会有它的记录，
         * 于是单元跑完全部 dev/review、run 都 completed 了，卡片还钉在 review 栏
         * （用户报「已完成但 workitem 还在 review 栏」）。
         */
        const itemNodeIndexes = scopes
            .map((scope, index) => (scope === 'item' ? index : -1))
            .filter((index) => index >= 0);
        const passedEveryItemNode =
            itemNodeIndexes.length > 0 &&
            itemNodeIndexes.every((index) => {
                const nodeId = steps[index];
                if (nodeId === undefined) return false;
                const record = own.filter((stepRun) => stepRun.nodeId === nodeId).at(-1);
                return record !== undefined && record.status === 'completed' && verdictOf(record) === 'pass';
            });
        const finished = state === 'completed' && passedEveryItemNode;
        return {
            id: unit.id,
            title: unit.title,
            lane: finished ? steps.length : lane,
            state,
            verdict,
            stepRunId: latest.id,
            ...(state === 'failed' && latest.attempts.length > 0
                ? { failReason: latest.attempts.at(-1)?.reason ?? '' }
                : {}),
        };
    });

    const blocked: BlockedItem[] = [];
    if (!terminal) {
        const latestByKey = new Map<string, StepRunLike>();
        for (const stepRun of [...stepRuns].sort((a, b) => a.createdAt - b.createdAt)) {
            if (stepRun.unitId === null) continue;
            latestByKey.set(`${stepRun.unitId}\u0000${stepRun.nodeId}`, stepRun);
        }
        for (const stepRun of latestByKey.values()) {
            if (stepRun.status !== 'failed') continue;
            blocked.push({
                unitId: stepRun.unitId as string,
                nodeId: stepRun.nodeId,
                reason: stepRun.attempts.at(-1)?.reason ?? '（没有记录失败原因）',
                at: stepRun.createdAt,
            });
        }
    }

    const runningRun = [...stepRuns].filter((stepRun) => stepRun.status === 'running').at(-1);
    const current =
        runningRun === undefined ? null : { nodeId: runningRun.nodeId, unitId: runningRun.unitId };

    return { phase, units, blocked, current };
}
