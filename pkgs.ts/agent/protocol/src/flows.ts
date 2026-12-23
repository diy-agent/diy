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
}

/** 批上的 flow 打勾态（只存打勾，不存步骤清单 —— 模板改动跟随最新） */
export interface BatchFlowState {
    steps: Record<string, FlowStepState>;
}

/** 派生的一个步骤（模板步骤 + 打勾态） */
export interface BatchFlowStepView {
    id: string;
    title: string;
    hint?: string;
    done: boolean;
    /** 打勾时刻；没打勾 = null */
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
}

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
    const stateOf = (stepId: string): { done: boolean; at: number | null } => {
        const state = batch.flow?.steps?.[stepId];
        if (state?.done !== true) return { done: false, at: null };
        return { done: true, at: typeof state.at === 'number' ? state.at : null };
    };
    const steps: BatchFlowStepView[] = (flowDef?.steps ?? []).map((step) => ({
        id: step.id,
        title: step.title,
        ...(step.hint === undefined ? {} : { hint: step.hint }),
        ...stateOf(step.id),
    }));
    const doneCount = steps.filter((step) => step.done).length;
    const current = steps.find((step) => !step.done)?.id ?? null;
    return {
        type: typeDef === undefined ? { id: typeId ?? '', name: typeId ?? '' } : { id: typeDef.id, name: typeDef.name },
        flow: flowDef === undefined ? null : { id: flowDef.id, name: flowDef.name },
        steps,
        current,
        done: flowDef === undefined || steps.every((step) => step.done),
        doneCount,
        total: steps.length,
    };
}

/**
 * 验收闸门的 flow 判据：有 flow 且没全 done → 返回人话错误（差哪几步）；否则 `undefined`。
 * 无 flow（旧批 type NULL / 普通聊天类型 / 找不到模板）→ 不挡验收。
 */
export function flowGateError(
    config: FlowsConfig | undefined | null,
    batch: BatchFlowFacts & { readonly id?: string },
): string | undefined {
    const view = batchFlowView(config, batch);
    if (view.flow === null || view.done) return undefined;
    const pending = view.steps.filter((step) => !step.done).map((step) => step.title);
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
    return { steps };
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
