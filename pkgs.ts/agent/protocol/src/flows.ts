// flows.ts —— 工作流（flow）+ 工作规范（workSpec）的**契约形状与纯判据**（批 24 定稿 v3）。
//
// 为什么放 protocol（而不是 work / server / UI 各一份）：形状 + 纯判据跨 server / 运行时 / UI 共用 ——
// 落中立契约包，谁都不用反向依赖谁（工具包 barrel 也能值导入这些纯函数，见 check-barrel-closure）。
//
// 批 24 口径（2026-12-24 用户定；v3 改为工作规范 + 默认工作态）：
//   · 工作流定义**独立共享**（flow 不带所属分组，可被多个规范引用）；flow 可归档不可删。
//   · **工作规范**（workSpec，风格）= 一组工作流 + 预留扩展字段（目前无）；系统自带一套默认演示规范。
//   项目选一个规范（默认演示规范），任务的 flow 只能从项目规范的流里选。
//   · 工作流挂 **Work 级**（`work_works.flow_id`；null = 普通态，默认工作态不再有启用开关）。
// 2026-12-28 批（work_batches）退役：**flow 游标迁到 Work 级**（`work_works.flow_current`）：
//   · `flow_current` 只记当前阶段：stageId | `__assess__` | null（null = 走完 / 无 flow）。
//   · 阶段动作 advance / skip / reject / assess；历史落 work_flow_events（只追加，不作闸门）。
//   · 模板改版：增删 / 重排 / 换阶段 ID → 绑定的 Work 置待评估；只改标题 / 提示 → 保留游标。
//   · 审批挡：`auto`（默认，agent 自行决定阶段推进）| `human`（人参与）；全局默认 + Work 可覆写。
//
// 2027-01-02（Work #352 u7 数据层）：
//   · flow / spec 存盘改 YAML（`flow.yaml` / `spec.yaml`；旧 json 自动转存留 .bak）；
//   · FlowDef 加 `desc?`（总要点）；WorkSpecDef 加 `types?: [{ id, name, flowId }]`（多 type 可指同一 flow）；
//   · Work 加 `typeId`（可空）+ currentFlowId（由 type 派生；换 type 直接切 flow 重置游标）；
//   · 默认规范只留一条「普通工作」模板（1 type + 1 flow，接单 → 做事 → 收尾）。

/** 一个 flow 步骤的定义（模板里的一份） */
export interface FlowStepDef {
    id: string;
    title: string;
    /** 给 bot 的判定提示 / 阶段指令（文字，不参与校验） */
    hint?: string;
}

/**
 * 工作类型（属于某个工作规范）：换 Work 的 type 就切到它派生的 flow。
 * 多个 type 可以指同一条 flow（例如「开发」「修 bug」各一套说法但走同一个流）。
 */
export interface FlowTypeDef {
    id: string;
    name: string;
    /** 该类型对应的 flow id */
    flowId: string;
}

/** 工作规范（风格）= 一组工作流 + 工作类型 + 预留扩展字段（未知字段读写原样保留） */
export interface WorkSpecDef {
    id: string;
    name: string;
    /** 内置演示规范（系统默认；可改、不可删，可恢复默认） */
    builtin?: boolean;
    /** 该规范包含的工作流 id（有序） */
    flows: string[];
    /** 工作类型（有序；可选 —— 老配置可能没有） */
    types?: FlowTypeDef[];
    /** 预留扩展字段（未来可能加；读写原样保留） */
    [key: string]: unknown;
}

/** 一条工作流（阶段模板）：独立共享，不和某个规范绑定 */
export interface FlowDef {
    id: string;
    name: string;
    /** 总要点（可放总 index skill 的引用文本，如「先看 /skill:dev-flow-index」；2027-01-02 期只存字段与读写，不解析） */
    desc?: string;
    /** 内置示范模板：默认自带（可改、不可删，可恢复默认） */
    builtin?: boolean;
    /** 归档：不再出现在可选列表（旧批仍可解析定义 / 事件）；不可删 */
    archived?: boolean;
    steps: FlowStepDef[];
}

/** `<home>/flow/index.json` —— 目录真源的总索引（有序 id） */
export interface FlowIndexFile {
    flows: string[];
    specs: string[];
}

/** 目录读出来的整张配置（flows / specs 按 index 顺序） */
export interface FlowCatalog {
    specs: WorkSpecDef[];
    flows: FlowDef[];
}

/** 审批挡：auto = 默认自动挡（agent 自行决定阶段推进 / 验收），human = 人参与 */
export type ApprovalMode = 'auto' | 'human';

/** `<home>/flow/settings.json`（全局审批挡默认） */
export interface FlowSettings {
    approvalMode: ApprovalMode;
}

/** 系统默认演示规范 id（项目未选规范时用它） */
export const DEFAULT_SPEC_ID = 'default';

export const DEFAULT_APPROVAL_MODE: ApprovalMode = 'auto';

/**
 * 生效的审批挡（三层，2026-12-30 Work #276）：Work 覆写 → project bot 覆写 → 全局默认 → 默认 auto。
 *
 * 为什么不把 project bot 塞进 `settings`：settings 是全局那一层（`<home>/flow/settings.json`），
 * project bot 是每个项目自己的覆盖，三层各有明确来源，合在一处会让「清掉覆盖」分辨不出来。
 */
export function resolveApprovalMode(layers?: {
    work?: ApprovalMode | null;
    projectBot?: ApprovalMode | null;
    global?: ApprovalMode | null;
}): ApprovalMode {
    return layers?.work ?? layers?.projectBot ?? layers?.global ?? DEFAULT_APPROVAL_MODE;
}

/** 生效的审批挡（旧两参数口径：任务覆写 → 全局设置 → 默认 auto；保留给既有调用方） */
export function effectiveApprovalMode(
    workMode?: ApprovalMode | null,
    settings?: { approvalMode?: ApprovalMode } | null,
): ApprovalMode {
    return resolveApprovalMode({ work: workMode, global: settings?.approvalMode });
}

/** 旧 `<home>/flows.json`（迁移 142 时代）—— 只给迁移拆分 / 回填读，新代码不写 */
export interface FlowScopeDef {
    id: string;
    name: string;
}
export interface LegacyBatchTypeDef {
    id: string;
    name: string;
    flowId: string | null;
    builtin?: boolean;
}
export interface LegacyFlowDef {
    id: string;
    name: string;
    scope: string;
    builtin?: boolean;
    steps: FlowStepDef[];
}
export interface LegacyFlowsConfig {
    scopes: FlowScopeDef[];
    types: LegacyBatchTypeDef[];
    flows: LegacyFlowDef[];
}

/** 待评估：批需要先「评估」选一个实际阶段（换流 / 模板改版 / 异常阶段） */
export const ASSESS_STAGE = '__assess__';

export type FlowMove = 'advance' | 'skip' | 'reject' | 'assess';
export type FlowEventKind = FlowMove | 'switch';

/** 执行事件（`work_flow_events` 一行，Work 级）：历史，只追加，不作闸门 / 勾选 */
export interface FlowEventRecord {
    workId: string;
    at: number;
    kind: FlowEventKind;
    /** 动作前的 current（null = 当时走完；null 也是「无」） */
    from: string | null;
    to: string | null;
    /** 动作后的 flow 模板 id（换流时 = 新流） */
    flowId: string;
    by: 'human' | 'bot' | 'system' | 'client';
    reason?: string;
}

/** 派生的一个步骤（按 current 位置推 done / current / pending） */
export interface FlowStepView {
    id: string;
    title: string;
    hint?: string;
    state: 'done' | 'current' | 'pending';
    /** 离开 / 进入这一步的时刻（来自执行事件；没有事件 = null） */
    at?: number | null;
    /** 这一步是被「跳过（skip）」越过的（来自执行事件） */
    skipped?: boolean;
}

/** 最近一次打回的人话视图（来自执行事件 kind=reject） */
export interface FlowRejectView {
    at: number;
    from: string | null;
    to: string;
    reason?: string;
    by?: 'human' | 'bot' | 'system' | 'client';
}

/** Work 级 flow 派生视图（上下文 / RPC / 闸门 / UI 共用一份算出来的东西） */
export interface FlowView {
    /** flow 模板（task.flowId 为空 / 找不到 = null = 无 flow，不挡验收） */
    flow: { id: string; name: string } | null;
    /** 所属工作规范（一个流可能被多个规范引用 → 取第一个；找不到 = null） */
    spec: { id: string; name: string } | null;
    steps: FlowStepView[];
    /** 当前阶段 id | `__assess__` | null（走完） */
    current: string | null;
    /** 待评估（current === `__assess__` 或游标已不在模板里） */
    assess: boolean;
    /** flow 是否走完（无 flow / current === null = true） */
    done: boolean;
    doneCount: number;
    total: number;
    /** 最近一次打回（事件里有 kind=reject 才有；没传事件 / 没打过 = 无） */
    reject?: FlowRejectView;
    /** 这一批的执行事件（工作流推进/跳过/打回/评估/换流；时间正序；没传 = 空数组） */
    events: FlowEventRecord[];
}

/** id 的合法形状（工作形式 / flow 模板 / 步骤 id 同一口径） */
const FLOW_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function isValidFlowId(id: string): boolean {
    return FLOW_ID_RE.test(id);
}

/** 内置示范 flow 模板 id（可改、不可删，可恢复默认）—— 2027-01-02 起只有「普通工作」一条 */
export const BUILTIN_FLOW_IDS = ['normal'] as const;

export function isBuiltinFlowId(id: string): boolean {
    return (BUILTIN_FLOW_IDS as readonly string[]).includes(id);
}

/** 默认示范配置（`<home>/flow/` 不存在 / 损坏时用这一份）：只留一个「普通工作」模板 */
export function defaultFlowCatalog(): FlowCatalog {
    return {
        specs: [
            {
                id: DEFAULT_SPEC_ID,
                name: '默认规范',
                builtin: true,
                flows: ['normal'],
                types: [{ id: 'normal', name: '普通工作', flowId: 'normal' }],
            },
        ],
        flows: [
            {
                id: 'normal',
                name: '普通工作',
                desc: '普通工作：接单 → 做事 → 收尾',
                builtin: true,
                steps: [
                    { id: 'accept', title: '接单', hint: '确认要做的事与范围' },
                    { id: 'work', title: '做事', hint: '完成这件事并核对结果' },
                    { id: 'wrap', title: '收尾', hint: '交付结果并说清遗留' },
                ],
            },
        ],
    };
}

function str(value: unknown): string {
    return typeof value === 'string' ? value : '';
}

export function parseSteps(raw: unknown): FlowStepDef[] | undefined {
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

/** 解析规范里的 `types`（宽容：坏行丢掉；不是数组 → undefined） */
export function parseSpecTypes(raw: unknown): FlowTypeDef[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const out: FlowTypeDef[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'object' || item === null) continue;
        const row = item as Record<string, unknown>;
        const id = str(row['id']).trim();
        const name = str(row['name']).trim();
        const flowId = str(row['flowId']).trim();
        if (!isValidFlowId(id) || name === '' || flowId === '' || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, name, flowId });
    }
    return out;
}

/**
 * 解析 / 归一一份**旧** flows 配置（`<home>/flows.json`，迁移 142 时代）—— 只给迁移读。
 * 顶层不是对象 / 三张表缺一张 → undefined（调用方回退默认配置）；行级脏数据丢掉。
 */
export function parseLegacyFlowsConfig(raw: unknown): LegacyFlowsConfig | undefined {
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
    const flows: LegacyFlowDef[] = [];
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
    const types: LegacyBatchTypeDef[] = [];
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

/** 旧配置 → 新目录形状（scopes→specs（每个 scope 一个规范，含它名下的 flow）；types 丢掉） */
export function legacyToCatalog(old: LegacyFlowsConfig): FlowCatalog {
    const specs: WorkSpecDef[] = old.scopes.map((scope) => ({
        id: scope.id,
        name: scope.name,
        flows: old.flows.filter((flow) => flow.scope === scope.id).map((flow) => flow.id),
    }));
    const seenSpec = new Set(specs.map((spec) => spec.id));
    const flows: FlowDef[] = old.flows.map((flow) => {
        if (!seenSpec.has(flow.scope)) {
            seenSpec.add(flow.scope);
            specs.push({ id: flow.scope, name: flow.scope, flows: [flow.id] });
        } else {
            const spec = specs.find((item) => item.id === flow.scope);
            if (spec !== undefined && !spec.flows.includes(flow.id)) spec.flows.push(flow.id);
        }
        return {
            id: flow.id,
            name: flow.name,
            ...(flow.builtin === true ? { builtin: true } : {}),
            steps: flow.steps,
        };
    });
    if (specs.length === 0) {
        specs.push({ id: DEFAULT_SPEC_ID, name: '默认规范', builtin: true, flows: flows.map((flow) => flow.id) });
    }
    return { specs, flows };
}

/** 按 id 找工作规范 */
export function specById(catalog: FlowCatalog | undefined | null, specId: string | null | undefined): WorkSpecDef | undefined {
    if (!specId) return undefined;
    return catalog?.specs.find((spec) => spec.id === specId);
}

/** 项目的规范（未选 / 找不到 → 默认演示规范；没有默认取第一个） */
export function specOfProject(catalog: FlowCatalog | undefined | null, workSpecId: string | null | undefined): WorkSpecDef | undefined {
    if (catalog === undefined || catalog === null) return undefined;
    return (
        specById(catalog, workSpecId) ??
        catalog.specs.find((spec) => spec.id === DEFAULT_SPEC_ID) ??
        catalog.specs[0]
    );
}

/** 一个流是否在该规范里（且流存在未归档）——归档的流不能再被任务选中（旧任务 / 旧批仍按 flowById 解析） */
export function flowInSpec(catalog: FlowCatalog | undefined | null, spec: WorkSpecDef | undefined, flowId: string): FlowDef | undefined {
    if (catalog === undefined || catalog === null || spec === undefined) return undefined;
    if (!spec.flows.includes(flowId)) return undefined;
    const flow = catalog.flows.find((item) => item.id === flowId);
    return flow !== undefined && flow.archived !== true ? flow : undefined;
}

/** 规范里按 id 找一个工作类型（没有 → undefined） */
export function typeById(
    spec: WorkSpecDef | undefined | null,
    typeId: string | null | undefined,
): FlowTypeDef | undefined {
    if (!typeId || spec === undefined || spec === null) return undefined;
    return spec.types?.find((type) => type.id === typeId);
}

/** type 派生的 flow id（type 为空 / 找不到 → null）—— 换 Work 的 type 时用它切 flow */
export function flowIdOfType(spec: WorkSpecDef | undefined | null, typeId: string | null | undefined): string | null {
    return typeById(spec, typeId)?.flowId ?? null;
}

/** 旧类型表 → `type id → flowId(null=普通聊天)` 映射（回填 task.flow_id 用） */
export function legacyTypeToFlowMap(old: LegacyFlowsConfig): Map<string, string | null> {
    return new Map(old.types.map((type) => [type.id, type.flowId] as const));
}

export function flowById(catalog: FlowCatalog | undefined | null, flowId: string | null | undefined): FlowDef | undefined {
    if (!flowId) return undefined;
    return catalog?.flows.find((flow) => flow.id === flowId);
}

/**
 * Work 级 flow 派生视图（**唯一算法**：上下文 / RPC / 闸门 / UI 都看这一份）。
 *
 *   flow    = task.flowId ? catalog.flows.find(id) : undefined
 *   current = task.flowCurrent（不在模板里 → 视作待评估）
 *   steps   = 模板步骤按 current 位置标 done / current / pending
 *   done    = flow === null || current === null
 */
export function flowView(
    catalog: FlowCatalog | undefined | null,
    workFlowId: string | null | undefined,
    flowCurrent: string | null | undefined,
    /** 这个 Work 的执行事件（时间正序；用来补 at / skipped / reject —— 可选，不传就只看 current） */
    events?: readonly FlowEventRecord[],
): FlowView {
    const flowDef = flowById(catalog, workFlowId);
    if (flowDef === undefined) {
        return {
            flow: null,
            spec: null,
            steps: [],
            current: null,
            assess: false,
            done: true,
            doneCount: 0,
            total: 0,
            events: [],
        };
    }
    const raw = flowCurrent ?? null;
    const index = raw === null || raw === ASSESS_STAGE ? -1 : flowDef.steps.findIndex((step) => step.id === raw);
    let current: string | null;
    if (raw === null) current = null;
    else if (raw === ASSESS_STAGE) current = ASSESS_STAGE;
    else current = index >= 0 ? raw : ASSESS_STAGE;
    const list = events ?? [];
    const timeOf = (stepId: string, state: 'done' | 'current' | 'pending'): number | null => {
        let at: number | null = null;
        for (const e of list) {
            if (state === 'done' && e.from === stepId && (e.kind === 'advance' || e.kind === 'skip')) at = e.at;
            if (state === 'current' && e.to === stepId) at = e.at;
        }
        return at;
    };
    const steps: FlowStepView[] = flowDef.steps.map((step, i) => {
        const state: 'done' | 'current' | 'pending' =
            current === null ? 'done' : current === ASSESS_STAGE ? 'pending' : i < index ? 'done' : i === index ? 'current' : 'pending';
        const at = timeOf(step.id, state);
        return {
            id: step.id,
            title: step.title,
            ...(step.hint === undefined ? {} : { hint: step.hint }),
            state,
            at,
            ...(list.some((e) => e.kind === 'skip' && e.from === step.id) ? { skipped: true } : {}),
        };
    });
    const specDef = catalog?.specs.find((spec) => spec.flows.includes(flowDef.id));
    const lastReject = [...list].reverse().find((e) => e.kind === 'reject');
    return {
        flow: { id: flowDef.id, name: flowDef.name },
        spec: specDef === undefined ? null : { id: specDef.id, name: specDef.name },
        steps,
        current,
        assess: current === ASSESS_STAGE,
        done: current === null,
        doneCount: current === null ? steps.length : current === ASSESS_STAGE ? 0 : Math.max(index, 0),
        total: steps.length,
        events: list.map((event) => ({ ...event })),
        ...(lastReject === undefined
            ? {}
            : {
                  reject: {
                      at: lastReject.at,
                      from: lastReject.from,
                      to: lastReject.to ?? lastReject.from ?? '',
                      ...(lastReject.reason === undefined ? {} : { reason: lastReject.reason }),
                      by: lastReject.by,
                  },
              }),
    };
}

/**
 * 验收闸的 flow 判据：flow 侧要求 `current === null`（走完）。返回人话错误；通过 = undefined。
 * 无 flow（task.flowId 为空 / 找不到模板）→ 不挡验收。
 */
export function flowGateError(view: FlowView): string | undefined {
    if (view.flow === null) return undefined;
    if (view.current === null) return undefined;
    if (view.assess) return 'flow 待评估：请先评估当前阶段（选一个阶段再走）';
    const title = view.steps.find((step) => step.id === view.current)?.title ?? view.current;
    return `flow 还没走完（当前：「${title}」）——推进 / 跳过到走完（current 为 null）才能验收`;
}

/**
 * 阶段动作的纯判据：给定 flow 模板 + 当前 state + 动作（+ 目标阶段）→ 新的 current。
 * 校验不过抛错（错误文案给人看，RPC / 工具原样透出）。
 */
export function transitionFlow(
    flow: FlowDef,
    flowCurrent: string | null | undefined,
    action: FlowMove,
    target?: string,
): string | null {
    const steps = flow.steps;
    const index = (id: string | null | undefined): number => steps.findIndex((step) => step.id === id);
    const raw = flowCurrent ?? null;
    const current = raw !== null && raw !== ASSESS_STAGE && index(raw) < 0 ? ASSESS_STAGE : raw;
    if (action === 'assess') {
        if (current !== ASSESS_STAGE) throw new Error('只有待评估的 flow 可以评估（先换流或模板改版）');
        if (target === undefined || index(target) < 0) {
            const ids = steps.map((step) => `${step.id}（${step.title}）`).join(' / ');
            throw new Error(`评估要给有效的目标阶段（可选：${ids}）`);
        }
        return target;
    }
    if (current === ASSESS_STAGE) throw new Error('这个 Work 的 flow 处于待评估状态：先用 action=assess 选一个阶段');
    if (action === 'reject') {
        if (target === undefined || index(target) < 0) {
            const ids = steps.map((step) => `${step.id}（${step.title}）`).join(' / ');
            throw new Error(`打回要给有效的目标阶段（可选：${ids}）`);
        }
        if (current !== null && index(target) >= index(current)) {
            const currentTitle = steps[index(current)]?.title ?? current;
            const targetTitle = steps[index(target)]?.title ?? target;
            throw new Error(`只能打回到更早的阶段（现在是「${currentTitle}」，不能打回到「${targetTitle}」）`);
        }
        return target;
    }
    if (current === null) throw new Error('这个 Work 的 flow 已经走完（没有当前阶段）——要重做用 action=reject');
    const next = steps[index(current) + 1]?.id ?? null;
    return next;
}

/** 可打回的目标阶段：当前阶段**之前**的步骤；已走完 = 全部；待评估 / 无 flow = 空 */
export function rejectTargets(view: FlowView): FlowStepView[] {
    if (view.flow === null || view.assess || view.steps.length === 0) return [];
    if (view.current === null) return view.steps;
    const index = view.steps.findIndex((step) => step.id === view.current);
    return index <= 0 ? [] : view.steps.slice(0, index);
}

/** 评估时可选的目标阶段（只有待评估时有） */
export function assessTargets(view: FlowView): FlowStepView[] {
    return view.assess ? view.steps : [];
}

