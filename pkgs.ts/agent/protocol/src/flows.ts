// flows.ts —— 批次类型 + flow（流程模板）的**契约形状**（纯类型，无运行时实现）。
//
// 为什么放在 protocol（而不是 work / server / UI 各一份）：
//   · 这些形状跨 server / 运行时 / UI 共用 —— 落中立契约包，谁都不用反向依赖谁；
//   · 纯判据（怎么算当前步 / 闸门）在 @diy-agent/work（纯函数），文件读写（flows.json）在
//     @diy-agent/diy2-runtime，装配在 apps/diy2 —— 各归各的层。

/** 一个 flow 步骤的定义（模板里的一份；步骤 id 用于批上打勾态的 key） */
export interface FlowStepDef {
    id: string;
    title: string;
    /** 给 bot 的判定提示（文字，不参与校验） */
    hint?: string;
}

/** 一个 flow 模板（全局配置；批按类型的 flowId 引用它） */
export interface FlowDef {
    id: string;
    name: string;
    /** 所属 scope（如 dev = 开发） */
    scope: string;
    /** 内置示范模板：默认自带（可改、不可删，可恢复默认） */
    builtin?: boolean;
    steps: FlowStepDef[];
}

/** 批次类型：绑定一个默认 flow（flowId = null = 无 flow，如普通聊天） */
export interface BatchTypeDef {
    id: string;
    name: string;
    flowId: string | null;
    /** 内置类型：不可删 */
    builtin?: boolean;
}

/** flow 模板 / 类型的 scope 分组（如 开发 / 金融） */
export interface FlowScopeDef {
    id: string;
    name: string;
}

/** `<home>/flows.json` 的整张配置（也是 `flows.list` 的返回） */
export interface FlowsConfig {
    scopes: FlowScopeDef[];
    types: BatchTypeDef[];
    flows: FlowDef[];
}

/** 批上一格步骤的打勾态（落 `work_batches.flow` 的 JSON） */
export interface FlowStepState {
    done: boolean;
    at?: number;
    /** 不适用（跳过）：不再算「未完成」、不挡验收（批 22 / u85）；与 done 互斥 */
    skipped?: boolean;
}

/**
 * 批上最近一次打回（留痕，批 22 / u68）：从哪步回到哪步、什么时候、为什么、谁打的。
 * 只留最近一次（更早的进 journal）；没打过 = 无此键。
 */
export interface FlowRejectRecord {
    at: number;
    /** 打回前在哪个步骤；null = 当时 flow 已全部完成（已到待验收） */
    from: string | null;
    /** 打回到哪个步骤 */
    to: string;
    reason?: string;
    /** 谁打回的：人在批次卡上点的 = human；bot 调工具 = bot */
    by?: 'human' | 'bot';
}

/** 批上的 flow 打勾态（只存打勾，不存步骤清单 —— 模板改动跟随最新） */
export interface BatchFlowState {
    steps: Record<string, FlowStepState>;
    /** 最近一次打回（批 22 / u68） */
    reject?: FlowRejectRecord;
}

/** 派生的一个步骤（模板步骤 + 打勾态） */
export interface BatchFlowStepView {
    id: string;
    title: string;
    hint?: string;
    done: boolean;
    /** 不适用（跳过）：与 done 互斥（批 22 / u85） */
    skipped?: boolean;
    /** 打勾 / 标不适用的时刻；没标 = null */
    at: number | null;
}

/** 批级 flow 派生视图（上下文 / RPC / 闸门 / UI 共用一份算出来的东西） */
export interface BatchFlowView {
    /** 类型（没设 = null） */
    type: { id: string; name: string } | null;
    /** flow 模板（类型 flowId 为空 / 找不到 = null = 无 flow，不挡验收） */
    flow: { id: string; name: string } | null;
    steps: BatchFlowStepView[];
    /** 当前步（第一个没 done 的）；全 done = null */
    current: string | null;
    /** flow 是否走完（无 flow / 步骤全 done = true） */
    done: boolean;
    doneCount: number;
    total: number;
    /** 最近一次打回（没打过 = 不带此键） */
    reject?: FlowRejectRecord;
}

/** 批的派生状态（全仓一份；`@diy-agent/work` 的 BatchStatus 从 protocol 转出） */
export type BatchStatus = 'not_started' | 'in_progress' | 'awaiting_accept' | 'closed';

// ── 纯判据（默认配置 / 解析归一 / 批的 flow 派生视图 / 验收闸门）────────────────
//
// 为什么放协议包而不是 work：工具包（work-tools）的 barrel 也要用这些纯函数，
// 而 barrel 值 import 不许经过域包（@diy-agent/work 在域包名单里，见 check-barrel-closure）。
// 放中立契约包（protocol）后：data 形状与纯判据同处一份，谁都能用、不制造反向依赖。

/** id 的合法形状（类型 / flow 模板 / scope / 步骤 id 同一口径） */
const FLOW_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function isValidFlowId(id: string): boolean {
    return FLOW_ID_RE.test(id);
}

/** 内置类型 id（不可删；默认 dev） */
export const BUILTIN_BATCH_TYPE_IDS = ['dev', 'bug', 'chat'] as const;
/** 内置示范 flow 模板 id（可改、不可删，可恢复默认） */
export const BUILTIN_FLOW_IDS = ['dev', 'bug'] as const;
/** 新批未指定类型时的缺省 */
export const DEFAULT_BATCH_TYPE_ID = 'dev';

export function isBuiltinBatchTypeId(id: string): boolean {
    return (BUILTIN_BATCH_TYPE_IDS as readonly string[]).includes(id);
}

export function isBuiltinFlowId(id: string): boolean {
    return (BUILTIN_FLOW_IDS as readonly string[]).includes(id);
}

/**
 * 默认示范配置（`<home>/flows.json` 不存在 / 损坏时用这一份）。
 *
 * 内置模板是**面向用户的通用示范 / 测试模板**（不专为 diy；文案不写 diy 自己的 skill / 命令）。
 */
export function defaultFlowsConfig(): FlowsConfig {
    return {
        scopes: [{ id: 'dev', name: '开发' }],
        types: [
            { id: 'dev', name: '需求开发', flowId: 'dev', builtin: true },
            { id: 'bug', name: 'bug 修复', flowId: 'bug', builtin: true },
            { id: 'chat', name: '普通聊天', flowId: null, builtin: true },
        ],
        flows: [
            {
                id: 'dev',
                name: '需求开发',
                scope: 'dev',
                builtin: true,
                steps: [
                    { id: 'dev', title: '开发', hint: '按需求完成实现与本地验证' },
                    { id: 'verify', title: '自审', hint: '自查改动与测试结果，确认无回归' },
                    { id: 'review', title: 'review', hint: '提交评审并处理反馈' },
                    { id: 'pr', title: 'PR', hint: '变更已提交为 PR（或等价合入请求）' },
                    { id: 'merge', title: '合入', hint: '变更已合入主干，现场清理完毕' },
                ],
            },
            {
                id: 'bug',
                name: 'bug 修复',
                scope: 'dev',
                builtin: true,
                steps: [
                    { id: 'repro', title: '复现', hint: '最小复现并确认问题' },
                    { id: 'fix', title: '修复', hint: '完成修复并让相关验证通过' },
                    { id: 'regress', title: '回归验证', hint: '回归相关测试与人工验证' },
                    { id: 'review-pr', title: 'review/PR', hint: '评审通过并提交 PR（或等价合入请求）' },
                    { id: 'merge', title: '合入', hint: '变更已合入主干，现场清理完毕' },
                ],
            },
        ],
    };
}

function str(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

function parseSteps(raw: unknown): FlowStepDef[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: FlowStepDef[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'object' || item === null) continue;
        const row = item as Record<string, unknown>;
        const id = str(row['id']).trim();
        const title = str(row['title']).trim();
        if (!isValidFlowId(id) || title === '' || seen.has(id)) continue;
        seen.add(id);
        const hint = str(row['hint']).trim();
        out.push({ id, title, ...(hint === '' ? {} : { hint }) });
    }
    return out;
}

/**
 * 解析 / 归一一份 flows 配置（读文件与 RPC 入参共用）。
 * 顶层不是对象 / 三张表缺一张 → `undefined`（调用方回退默认配置）；行级脏数据丢掉。
 */
export function parseFlowsConfig(raw: unknown): FlowsConfig | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const doc = raw as Record<string, unknown>;
    if (!Array.isArray(doc['scopes']) || !Array.isArray(doc['types']) || !Array.isArray(doc['flows'])) {
        return undefined;
    }
    const seenScopes = new Set<string>();
    const scopes: FlowScopeDef[] = [];
    for (const item of doc['scopes']) {
        if (typeof item !== 'object' || item === null) continue;
        const row = item as Record<string, unknown>;
        const id = str(row['id']).trim();
        const name = str(row['name']).trim();
        if (!isValidFlowId(id) || name === '' || seenScopes.has(id)) continue;
        seenScopes.add(id);
        scopes.push({ id, name });
    }
    const seenFlows = new Set<string>();
    const flows: FlowDef[] = [];
    for (const item of doc['flows']) {
        if (typeof item !== 'object' || item === null) continue;
        const row = item as Record<string, unknown>;
        const id = str(row['id']).trim();
        const name = str(row['name']).trim();
        const scope = str(row['scope']).trim();
        if (!isValidFlowId(id) || name === '' || scope === '' || seenFlows.has(id)) continue;
        const steps = parseSteps(row['steps']);
        if (steps === undefined) continue;
        seenFlows.add(id);
        flows.push({ id, name, scope, ...(row['builtin'] === true ? { builtin: true } : {}), steps });
    }
    const flowIds = new Set(flows.map((flow) => flow.id));
    const seenTypes = new Set<string>();
    const types: BatchTypeDef[] = [];
    for (const item of doc['types']) {
        if (typeof item !== 'object' || item === null) continue;
        const row = item as Record<string, unknown>;
        const id = str(row['id']).trim();
        const name = str(row['name']).trim();
        if (!isValidFlowId(id) || name === '' || seenTypes.has(id)) continue;
        seenTypes.add(id);
        const flowIdRaw = row['flowId'];
        // 引用不存在的 flow → 归一成 null（无 flow），不带着悬空引用往下跑
        const flowId = typeof flowIdRaw === 'string' && flowIds.has(flowIdRaw) ? flowIdRaw : null;
        types.push({ id, name, flowId, ...(row['builtin'] === true ? { builtin: true } : {}) });
    }
    return { scopes, types, flows };
}

/** 批里能参与 flow 派生的字段（store 的 BatchRecord 原样传得进来） */
export interface BatchFlowFacts {
    readonly type?: string | null;
    readonly flow?: BatchFlowState | null;
}

/**
 * 批的 flow 派生视图（**唯一算法**：上下文 / RPC / 闸门 / UI 都看这一份）。
 *
 *   batchType = types.find(id === batch.type) ?? null
 *   flow      = batchType?.flowId ? flows.find(id === flowId) : null
 *   steps     = flow.steps.map(s => ({ id, title, hint, done, at }))
 *   current   = steps.find(!done) ?? null
 *   done      = flow === null || steps.every(done)
 */
export function batchFlowView(config: FlowsConfig | undefined | null, batch: BatchFlowFacts): BatchFlowView {
    const typeId = batch.type ?? null;
    const typeDef = typeId === null ? undefined : config?.types.find((type) => type.id === typeId);
    const flowDef = typeDef?.flowId ? config?.flows.find((flow) => flow.id === typeDef.flowId) : undefined;
    if (typeDef === undefined && flowDef === undefined) {
        return {
            type: typeId === null ? null : { id: typeId, name: typeId },
            flow: null,
            steps: [],
            current: null,
            done: true,
            doneCount: 0,
            total: 0,
        };
    }
    const stateOf = (stepId: string): { done: boolean; skipped: boolean; at: number | null } => {
        const state = batch.flow?.steps?.[stepId];
        if (state?.skipped === true) {
            return { done: false, skipped: true, at: typeof state.at === 'number' ? state.at : null };
        }
        if (state?.done !== true) return { done: false, skipped: false, at: null };
        return { done: true, skipped: false, at: typeof state.at === 'number' ? state.at : null };
    };
    const steps: BatchFlowStepView[] = (flowDef?.steps ?? []).map((step) => {
        const state = stateOf(step.id);
        return {
            id: step.id,
            title: step.title,
            ...(step.hint === undefined ? {} : { hint: step.hint }),
            done: state.done,
            ...(state.skipped ? { skipped: true } : {}),
            at: state.at,
        };
    });
    const resolved = (step: BatchFlowStepView): boolean => step.done || step.skipped === true;
    const doneCount = steps.filter(resolved).length;
    const current = steps.find((step) => !resolved(step))?.id ?? null;
    return {
        type: typeDef === undefined ? { id: typeId ?? '', name: typeId ?? '' } : { id: typeDef.id, name: typeDef.name },
        flow: flowDef === undefined ? null : { id: flowDef.id, name: flowDef.name },
        steps,
        current,
        done: flowDef === undefined || steps.every(resolved),
        doneCount,
        total: steps.length,
        ...(batch.flow?.reject === undefined ? {} : { reject: batch.flow.reject }),
    };
}

/**
 * 批状态派生（唯一算法，批 22 / u69）：
 *   · closed → `closed`
 *   · 批里还没有（存在的）需求 → `not_started`
 *   · 有需求 open **或 flow 没走完** → `in_progress`
 *   · 需求全 done 且 flow 走完（无 flow / 无配置 = 算走完）→ `awaiting_accept`
 *
 * 为什么要看 flow（2026-12-23 用户裁）：flow 没走完但需求全 done 时若派生成「待验收」，
 * 批卡的「待验收」会和「当前阶段 = 开发」自相矛盾（打回后就是这样）。
 */
export function deriveBatchStatus(input: {
    closed: boolean;
    /** 批里引用的、库里真存在的需求的状态（缺失的不算） */
    requirementStatuses: readonly string[];
    /** flow 是否走完（无 flow / 无配置 = true） */
    flowDone: boolean;
}): BatchStatus {
    if (input.closed) return 'closed';
    if (input.requirementStatuses.length === 0) return 'not_started';
    if (input.requirementStatuses.some((status) => status === 'open')) return 'in_progress';
    return input.flowDone ? 'awaiting_accept' : 'in_progress';
}

/**
 * 给「只按需求算出来的状态」补上 flow（批 22 / u69）：待验收但 flow 没走完 → 进行中。
 * 边界层（RPC / 上下文 / 工具摘要）手里已有 store 算的状态 + 批记录时用这一句；
 * 直接有需求状态清单的地方用 `deriveBatchStatus`。
 */
export function statusWithFlow(status: BatchStatus, view: BatchFlowView): BatchStatus {
    return status === 'awaiting_accept' && view.flow !== null && !view.done ? 'in_progress' : status;
}

/**
 * 验收闸门还差哪些步骤（`flowGateError` / 验收按钮 / 闸门共用一份）：
 *   · 已完成 / 不适用（skipped）→ 不算；
 *   · 末步留给「人点验收」本身（`acceptBatch` 通过后会自动把它补勾）→ 不算，
 *     否则末步「人验收完成」会把自己挡在验收闸门之外（批 22 / u85）。
 */
export function gatePendingSteps(view: BatchFlowView): BatchFlowStepView[] {
    if (view.flow === null) return [];
    const lastIndex = view.steps.length - 1;
    return view.steps.filter((step, index) => index < lastIndex && !step.done && step.skipped !== true);
}

/**
 * 验收闸门的 flow 判据：有 flow 且还有要补的步骤 → 返回人话错误（差哪几步）；否则 `undefined`。
 * 无 flow（旧批 type NULL / 普通聊天类型 / 找不到模板）→ 不挡验收。
 */
export function flowGateError(
    config: FlowsConfig | undefined | null,
    batch: BatchFlowFacts & { readonly id?: string },
): string | undefined {
    const view = batchFlowView(config, batch);
    if (view.flow === null) return undefined;
    const pending = gatePendingSteps(view).map((step) => step.title);
    if (pending.length === 0) return undefined;
    return `flow 还没走完：${pending.join('、')}`;
}

/** 批上某一步的下一份打勾态（工具 `batch action=step` 用；返回新对象，不改原值） */
export function nextFlowState(
    current: BatchFlowState | null | undefined,
    stepId: string,
    done: boolean,
    at: number,
): BatchFlowState {
    const steps = { ...(current?.steps ?? {}) };
    if (done) steps[stepId] = { done: true, at };
    else delete steps[stepId];
    // 最近打回记录原样保留（推进步骤不清掉它）
    return { ...(current?.reject === undefined ? {} : { reject: current.reject }), steps };
}

/**
 * 把当前步标「不适用 / 跳过」（批 22 / u85；工具 `batch action=skip` 用）：
 * 不适用步骤不再算「未完成」、不挡验收（`gatePendingSteps` 不看它）；与 done 互斥。
 */
export function skipFlowState(
    current: BatchFlowState | null | undefined,
    stepId: string,
    at: number,
): BatchFlowState {
    const steps = { ...(current?.steps ?? {}) };
    steps[stepId] = { done: false, skipped: true, at };
    return { ...(current?.reject === undefined ? {} : { reject: current.reject }), steps };
}

/**
 * 打回到 `to` 步骤后的新 flow 打勾态（批 22 / u68）：
 *   · **级联清空**：`to` 及之后的步骤勾一律清掉（模板顺序，不是传进来的打勾顺序）；
 *   · `to` 之前的勾保留（前面确实验收过的阶段不重做）；
 *   · 记下这次打回：at / from（打回前的当前步，全 done = null）/ to / reason / by。
 */
export function rejectFlowState(
    current: BatchFlowState | null | undefined,
    view: BatchFlowView,
    to: string,
    at: number,
    extra: { reason?: string; by?: 'human' | 'bot' } = {},
): BatchFlowState {
    const index = view.steps.findIndex((step) => step.id === to);
    if (index < 0) {
        const ids = view.steps.map((step) => `${step.id}（${step.title}）`).join(' / ');
        throw new Error(`flow 没有步骤 ${to}（可用：${ids}）`);
    }
    // 只能往回（批 22 / u72）：目标必须早于当前步（flow 全 done = 任意步）——
    // 当前在「开发」却打回到「PR」是往前跳，不是打回（2026-12-23 lab 真踩过）
    if (view.current !== null) {
        const currentIndex = view.steps.findIndex((step) => step.id === view.current);
        if (index >= currentIndex) {
            const currentTitle = view.steps[currentIndex]?.title ?? view.current;
            const targetTitle = view.steps[index]?.title ?? to;
            throw new Error(`只能打回到更早的阶段（现在是「${currentTitle}」，不能打回到「${targetTitle}」）`, {
                cause: { code: 'agent/flow-reject-forward' },
            });
        }
    }
    const steps: BatchFlowState['steps'] = { ...(current?.steps ?? {}) };
    for (const step of view.steps.slice(index)) delete steps[step.id];
    const reason = (extra.reason ?? '').trim();
    const reject: FlowRejectRecord = {
        at,
        from: view.current,
        to,
        ...(extra.by === undefined ? {} : { by: extra.by }),
        ...(reason === '' ? {} : { reason }),
    };
    return { steps, reject };
}

/**
 * 可打回的目标阶段（批 22 / u72）：当前步**之前**的步骤；flow 已全 done（current = null）= 全部步骤。
 * 第一步还没推进（没有可打回的） = 空数组（UI 不给打回入口）。
 */
export function rejectTargets(view: BatchFlowView): BatchFlowStepView[] {
    if (view.flow === null) return [];
    if (view.current === null) return view.steps;
    const index = view.steps.findIndex((step) => step.id === view.current);
    return index <= 0 ? [] : view.steps.slice(0, index);
}

/** 按 id 找 flow 模板（找不到 = undefined） */
export function flowDefOf(config: FlowsConfig | undefined | null, flowId: string | null | undefined): FlowDef | undefined {
    if (!flowId) return undefined;
    return config?.flows.find((flow) => flow.id === flowId);
}

/** 按 id 找批次类型（找不到 = undefined） */
export function batchTypeOf(
    config: FlowsConfig | undefined | null,
    typeId: string | null | undefined,
): BatchTypeDef | undefined {
    if (!typeId) return undefined;
    return config?.types.find((type) => type.id === typeId);
}

/** 类型绑定的 flow 模板 id（无类型 / 找不到 / 无 flow = null） */
export function flowIdOfBatchType(
    config: FlowsConfig | undefined | null,
    typeId: string | null | undefined,
): string | null {
    return batchTypeOf(config, typeId)?.flowId ?? null;
}

/**
 * 换批次类型时旧 flow 勾选要不要清掉（批 22 / u85）：
 * 换到另一个 flow 模板（或无 flow）就清 —— 只存打勾态按 step id 对，id 撞名会把旧流程的勾
 * 误继承成错序状态（2026-12-24 批 23 真遇到：dev/verify 被带过来、current 退回 req）。
 */
export function flowResetsOnTypeChange(
    config: FlowsConfig | undefined | null,
    prevType: string | null | undefined,
    nextType: string | null | undefined,
): boolean {
    if (prevType === nextType) return false;
    return flowIdOfBatchType(config, prevType) !== flowIdOfBatchType(config, nextType);
}
