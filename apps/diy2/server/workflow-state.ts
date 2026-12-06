// workflow-state.ts —— 工作流**状态的唯一派生入口**（2026-12-03 用户：状态收到工作流抽象里，
// 只由 core server 管理，UI 不要再派生状态）。
//
// 为什么要有这个文件：同一个事实（「这一步做完没有」）以前有 4 个读法 ——
// 卡片读「该单元最后一条」、横幅读「stepRuns 里有没有 failed」、计数自己数一遍、
// 后端调度又 filter 一次。修一只好一只，剩下三个继续错。现在：
//
//   step_runs（append-only 历史） + run（主状态） ──snapshotOf()──▶ 界面要的一切
//
// UI 只渲染它的输出，不再 import 任何 filter 规则；后端推进也从同一份 items 读
// 「下一步该跑谁」。规则只有一份，测试只钉一处。
//
// 2026-12-04 简化：拆合去掉，工作项平铺 —— 不再有 `scopes`（整批 / 逐项段），
// 「进 Done」的判据退化成一句话：**这个工作项在模板每个节点上都 pass 了**。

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

/** 一条「卡住」：某 (工作项, 节点) 的最新一次执行失败了，等人裁决 */
export interface BlockedItem {
    readonly unitId: string;
    readonly nodeId: string;
    readonly reason: string;
    readonly at: number;
}

/** 一条需求在界面上的样子（派生，不是存储） */
export interface RequirementState {
    readonly id: string;
    readonly title: string;
    /** 验收条件（人对需求清单验收时对照它） */
    readonly accept: string;
    /**
     * open   = 没有工作项覆盖（启动校验会拦，理论上只出现在老数据）
     * doing  = 覆盖它的工作项还没全部通过
     * met    = 覆盖项全部通过（待人验收 / 已满足）
     * rejected = 人验收打回，或覆盖项有失败
     * dropped = 人显式放弃
     */
    readonly state: 'open' | 'doing' | 'met' | 'rejected' | 'dropped';
    /** 人的验收结论（pass / reject）；没批过 = undefined。UI 直接用它，别再回头查 brief */
    readonly verdict?: 'pass' | 'reject';
    /** 覆盖它的工作项（id + 该工作项的展示状态） */
    readonly coveredBy: readonly { readonly unitId: string; readonly state: UnitState['state'] }[];
}

/** 一次运行在某一刻的**全部界面状态** */
export interface RunSnapshot {
    readonly phase: 'running' | 'awaiting' | 'paused' | 'blocked' | 'completed' | 'cancelled';
    /** 需求清单（需求批次模型：人验收看这个，工作项只是零件） */
    readonly requirements: readonly RequirementState[];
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
    /** 服务哪几条需求（brief.requirements[].id） */
    readonly covers?: readonly string[];
    readonly dropped?: boolean;
}

export interface RequirementLike {
    readonly id: string;
    readonly title: string;
    readonly accept: string;
    readonly dropped?: boolean;
    readonly verdict?: 'pass' | 'reject';
}

function verdictOf(stepRun: StepRunLike | undefined): 'pass' | 'reject' | 'unknown' {
    if (stepRun === undefined) return 'unknown';
    const value = (stepRun.output as { value?: { verdict?: string } } | null)?.value;
    if (value?.verdict === 'reject') return 'reject';
    if (value?.verdict === 'pass') return 'pass';
    return 'unknown';
}

/** 该工作项的执行记录，按时间升序 */
function runsOfUnit(stepRuns: readonly StepRunLike[], unitId: string): StepRunLike[] {
    return [...stepRuns].filter((stepRun) => stepRun.unitId === unitId).sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * 把「历史记录 + run 主状态」折成界面要的一份快照。
 *
 * 判据全部写在这里（不再散落 UI）：
 *   · 工作项的展示状态 = 该工作项**最后一条**执行（任何节点）—— 与卡片同源；
 *   · 进 Done 栏 = 模板**每个节点**的最新一条都是 completed + pass；
 *   · 卡住 = 同一 (工作项, 节点) 的**最新一条**是 failed，且 run 不是终态；
 *   · run 终态（completed / cancelled）之后，失败只算历史，不再点亮任何横幅。
 */
export function snapshotOf(input: {
    status: string;
    steps: readonly string[];
    /** 需求清单（老 run 没有 → 空数组，界面只说工作项） */
    requirements?: readonly RequirementLike[];
    items: readonly WorkItemLike[];
    stepRuns: readonly StepRunLike[];
}): RunSnapshot {
    const { status, steps, stepRuns } = input;
    const phase: RunSnapshot['phase'] =
        status === 'paused' ||
        status === 'blocked' ||
        status === 'completed' ||
        status === 'cancelled' ||
        status === 'awaiting'
            ? status
            : 'running';
    const terminal = status === 'completed' || status === 'cancelled';

    const units = input.items
        .filter((unit) => unit.dropped !== true)
        .map((unit): UnitState => {
            const own = runsOfUnit(stepRuns, unit.id);
            const latest = own.at(-1);

            // 整次运行已终止：没走完的工作项跟着显示「已终止」，不再画成「排队」
            if (status === 'cancelled') {
                const verdict = verdictOf(latest);
                const doneAlready = latest !== undefined && latest.status === 'completed' && verdict === 'pass' && passedEveryNode(own, steps);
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
                return { id: unit.id, title: unit.title, lane: 0, state: 'queued', verdict: 'unknown' };
            }

            const lane = Math.max(0, steps.indexOf(latest.nodeId));
            const verdict = verdictOf(latest);
            const state =
                latest.status === 'running' ? 'running' : latest.status === 'failed' ? 'failed' : 'completed';
            const finished = state === 'completed' && passedEveryNode(own, steps);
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

    /*
     * 需求状态（需求批次模型）：**需求是原件，工作项是零件** ——
     * 一条需求的状态完全由「覆盖它的工作项」推出来，不单独存（两份状态迟早打架）。
     */
    const unitStateById = new Map(units.map((unit) => [unit.id, unit] as const));
    const requirements = (input.requirements ?? []).map((need): RequirementState => {
        const covering = input.items.filter((item) => (item.covers ?? []).includes(need.id));
        const coveredBy = covering.map((item) => ({
            unitId: item.id,
            state: unitStateById.get(item.id)?.state ?? 'queued',
        }));
        const base = {
            id: need.id,
            title: need.title,
            accept: need.accept,
            ...(need.verdict === undefined ? {} : { verdict: need.verdict }),
        };
        if (need.dropped === true) return { ...base, state: 'dropped', coveredBy };
        if (coveredBy.length === 0) return { ...base, state: 'open', coveredBy };
        // 人的打回优先于执行状态：打回后工作项会被重置重做，只看工作项会显示成「在做」
        if (need.verdict === 'reject') return { ...base, state: 'rejected', coveredBy };
        if (coveredBy.some((entry) => entry.state === 'failed' || entry.state === 'cancelled')) {
            return { ...base, state: 'rejected', coveredBy };
        }
        const allMet = covering.every((item) => {
            const state = unitStateById.get(item.id);
            return state !== undefined && state.lane >= steps.length;
        });
        return { ...base, state: allMet ? 'met' : 'doing', coveredBy };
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

    return { phase, requirements, units, blocked, current };
}

/** 模板每个节点的最新一条都是 completed + pass（= 这个工作项走完了） */
function passedEveryNode(own: readonly StepRunLike[], steps: readonly string[]): boolean {
    if (steps.length === 0) return false;
    return steps.every((nodeId) => {
        const record = own.filter((stepRun) => stepRun.nodeId === nodeId).at(-1);
        return record !== undefined && record.status === 'completed' && verdictOf(record) === 'pass';
    });
}
