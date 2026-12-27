// flows.ts —— 工作流（flow）定义 + 工作规范（workSpec）与存储（目录真源 `<home>/flow/`，批 24 定稿 v3）。
//
// 为什么真源是文件目录：全局配置不属于某个库的状态；目录里每条 flow 还能带自己的扩展文件
// （`flow/flows/<flowId>/` 预留给该 flow 的脚本 / 其它扩展）。形状在 @diy-agent/protocol。
//
// 布局（v3）：
//   <home>/flow/index.json                   { flows: [有序 flowId], specs: [有序 specId] }
//   <home>/flow/flows/<flowId>/flow.json     FlowDef（id / name / builtin / archived / steps）—— 独立共享
//   <home>/flow/specs/<specId>/spec.json     WorkSpecDef（id / name / builtin / flows: [flowId…] + 预留扩展字段）
//   <home>/flow/settings.json                FlowSettings（{ approvalMode: 'auto' | 'human' }）
//
// 兼容：
//   · 旧 `<home>/flows.json`（迁移 142 时代：scopes / types / flows）→ 首次读拆成目录，留 `.bak`；
//   · 批 24 v2 的旧目录布局（index.json 的 `workForms` + `specs/<flowId>/flow.json` 带 `formId`）
//     → 读时转成 v3 并落盘（workForm → 规范（含该 formId 的流）；flow 去掉 formId）。
//
// 内置：示范 flow 模板 dev / bug 可改、不可删，可恢复默认；flow 只能归档（archived）不能删；
// 工作规范（内置默认规范 `default`）可改、不可删；删除规范 / 删形式由调用方先查项目引用。

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, readdir, writeFile, copyFile, constants } from 'node:fs/promises';
import { join } from 'node:path';

import type {
    ApprovalMode,
    FlowCatalog,
    FlowDef,
    FlowIndexFile,
    FlowSettings,
    FlowStepDef,
    LegacyFlowsConfig,
    WorkSpecDef,
} from '@diy-agent/protocol';
import {
    DEFAULT_APPROVAL_MODE,
    DEFAULT_SPEC_ID,
    defaultFlowCatalog,
    isBuiltinFlowId,
    isValidFlowId,
    legacyToCatalog,
    parseLegacyFlowsConfig,
} from '@diy-agent/protocol';

export const FLOW_DIR = 'flow';
export const FLOW_INDEX_FILE = 'index.json';
export const FLOW_SETTINGS_FILE = 'settings.json';
/** flow-loop 配置（只读模式 / 自动挡独立开关等；形状/校验在 @diy-agent/flow-loop 的 normalizeFlowLoopSettings） */
export const FLOW_LOOP_SETTINGS_FILE = 'flow-loop.json';
export const LEGACY_FLOWS_FILE = 'flows.json';

const FLOW_NAME_MAX = 80;
const STEP_ID_MAX = 48;
const SPEC_NAME_MAX = 40;

function fail(message: string, code: string): never {
    // error-code-ok: fail() 统一把 code 塞进 cause.code（每个调用点传的 code 都是 flows/*）
    throw new Error(message, { cause: { code } });
}

async function exists(path: string): Promise<boolean> {
    try {
        await readFile(path);
        return true;
    } catch {
        return false;
    }
}

async function atomicWrite(path: string, text: string): Promise<void> {
    const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, path);
}

function nonEmpty(value: string, what: string, code = 'flows/bad-input'): string {
    const text = value.trim();
    if (text === '') fail(`${what}不能为空`, code);
    return text;
}

function normalizeSteps(raw: unknown): FlowStepDef[] {
    if (!Array.isArray(raw)) fail('steps 要是数组', 'flows/bad-steps');
    const steps: FlowStepDef[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'object' || item === null) fail('step 必须是对象', 'flows/bad-steps');
        const row = item as Record<string, unknown>;
        const id = typeof row['id'] === 'string' ? row['id'].trim() : '';
        const title = typeof row['title'] === 'string' ? row['title'].trim() : '';
        if (!isValidFlowId(id) || id.length > STEP_ID_MAX) {
            fail(`步骤 id 不合法：${id || '(空)'}（小写字母 / 数字 / 连字符）`, 'flows/bad-steps');
        }
        if (seen.has(id)) fail(`步骤 id 重复：${id}`, 'flows/bad-steps');
        if (title === '') fail(`步骤「${id}」缺 title`, 'flows/bad-steps');
        seen.add(id);
        const hint = typeof row['hint'] === 'string' ? row['hint'].trim() : '';
        steps.push({ id, title, ...(hint === '' ? {} : { hint }) });
    }
    if (steps.length === 0) fail('flow 模板至少要有一个步骤', 'flows/bad-steps');
    return steps;
}

function normalizeStepsForSave(raw: unknown): FlowStepDef[] {
    if (!Array.isArray(raw)) fail('steps 要是数组', 'flows/bad-steps');
    if (raw.length === 0) fail('flow 模板至少要有一个步骤', 'flows/bad-steps');
    return normalizeSteps(raw);
}

/** 规范上的扩展字段：只认自己知道的键，其余原样留着（预留扩展） */
function specExtras(raw: Record<string, unknown>): Record<string, unknown> {
    const extras: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
        if (key === 'id' || key === 'name' || key === 'builtin' || key === 'flows') continue;
        extras[key] = value;
    }
    return extras;
}

function normalizeSpec(raw: Record<string, unknown>): WorkSpecDef | undefined {
    const id = typeof raw['id'] === 'string' ? raw['id'].trim() : '';
    const name = typeof raw['name'] === 'string' ? raw['name'].trim() : '';
    if (!isValidFlowId(id) || name === '') return undefined;
    const flows = Array.isArray(raw['flows'])
        ? raw['flows'].filter((item): item is string => typeof item === 'string' && item !== '')
        : [];
    const deduped = [...new Set(flows)];
    return {
        ...specExtras(raw),
        id,
        name,
        ...(raw['builtin'] === true ? { builtin: true } : {}),
        flows: deduped,
    };
}

function validateCatalog(catalog: FlowCatalog): void {
    const flowSeen = new Set<string>();
    for (const flow of catalog.flows) {
        if (!isValidFlowId(flow.id) || flow.name.trim() === '' || flowSeen.has(flow.id)) {
            fail(`flow id / 名称不合法或重复：${flow.id || '(空)'}`, 'flows/bad-catalog');
        }
        flowSeen.add(flow.id);
        normalizeSteps(flow.steps);
    }
    if (catalog.specs.length === 0) fail('至少保留一个工作规范', 'flows/bad-catalog');
    const specSeen = new Set<string>();
    for (const spec of catalog.specs) {
        if (!isValidFlowId(spec.id) || spec.name.trim() === '' || specSeen.has(spec.id)) {
            fail(`规范 id / 名称不合法或重复：${spec.id || '(空)'}`, 'flows/bad-catalog');
        }
        specSeen.add(spec.id);
        if (spec.id === DEFAULT_SPEC_ID && spec.builtin !== true) {
            fail('默认规范要标 builtin', 'flows/bad-catalog');
        }
        for (const flowId of spec.flows) {
            if (!flowSeen.has(flowId)) fail(`规范 ${spec.id} 引用了不存在的工作流：${flowId}`, 'flows/bad-catalog');
        }
    }
}

/** 旧配置读出来（迁移拆分 / 回填 mapping 用）—— 没有 / 损坏 → undefined */
export async function readLegacyFlows(home: string): Promise<LegacyFlowsConfig | undefined> {
    for (const name of [`${LEGACY_FLOWS_FILE}.bak`, LEGACY_FLOWS_FILE]) {
        let raw: string;
        try {
            raw = await readFile(join(home, name), 'utf8');
        } catch {
            continue;
        }
        try {
            const parsed = parseLegacyFlowsConfig(JSON.parse(raw));
            if (parsed !== undefined) return parsed;
        } catch {
            /* 坏文件：试下一个 */
        }
    }
    return undefined;
}

/** 读一条 flow 定义（v3 路径；兼容 v2 的 specs/<id>/flow.json 位置） */
async function readFlowFile(root: string, id: string): Promise<FlowDef | undefined> {
    for (const rel of [join('flows', id, 'flow.json'), join('specs', id, 'flow.json')]) {
        try {
            const raw = JSON.parse(await readFile(join(root, rel), 'utf8')) as Record<string, unknown>;
            const flowId = typeof raw['id'] === 'string' && raw['id'] !== '' ? raw['id'] : id;
            const name = typeof raw['name'] === 'string' ? raw['name'] : '';
            if (name.trim() === '' || !Array.isArray(raw['steps'])) continue;
            return {
                id: flowId,
                name,
                ...(raw['builtin'] === true ? { builtin: true } : {}),
                ...(raw['archived'] === true ? { archived: true } : {}),
                steps: Array.isArray(raw['steps']) ? (raw['steps'] as FlowStepDef[]) : [],
            };
        } catch {
            /* 试下一个位置 */
        }
    }
    return undefined;
}

/** v2 目录布局（index 里有 workForms）→ v3 形状（workForm 变成工作规范） */
async function convertV2Layout(root: string, doc: Record<string, unknown>): Promise<FlowCatalog | undefined> {
    const workForms = Array.isArray(doc['workForms'])
        ? doc['workForms'].filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null)
        : [];
    const ids = Array.isArray(doc['flows']) ? doc['flows'].filter((id): id is string => typeof id === 'string') : [];
    const flows: Array<FlowDef & { formId?: string }> = [];
    for (const id of ids) {
        try {
            const raw = JSON.parse(await readFile(join(root, 'specs', id, 'flow.json'), 'utf8')) as Record<string, unknown>;
            const steps = Array.isArray(raw['steps']) ? (raw['steps'] as FlowStepDef[]) : [];
            flows.push({
                id: String(raw['id'] ?? id),
                name: String(raw['name'] ?? ''),
                ...(raw['builtin'] === true ? { builtin: true } : {}),
                ...(raw['archived'] === true ? { archived: true } : {}),
                steps,
                ...(typeof raw['formId'] === 'string' ? { formId: raw['formId'] } : {}),
            });
        } catch {
            /* 缺文件的流丢掉 */
        }
    }
    const specs: WorkSpecDef[] = workForms.map((form) => {
        const id = String(form['id'] ?? '');
        const name = String(form['name'] ?? id);
        return {
            id,
            name,
            ...(id === DEFAULT_SPEC_ID ? { builtin: true } : {}),
            flows: flows.filter((flow) => flow.formId === id).map((flow) => flow.id),
        };
    });
    const looseFlows = flows.filter((flow) => flow.formId === undefined || !specs.some((spec) => spec.id === flow.formId));
    if (looseFlows.length > 0) {
        const first = specs[0] ?? { id: DEFAULT_SPEC_ID, name: '默认规范', builtin: true, flows: [] as string[] };
        if (specs.length === 0) specs.push(first);
        for (const flow of looseFlows) if (!first.flows.includes(flow.id)) first.flows.push(flow.id);
    }
    const cleanedFlows: FlowDef[] = flows.map(({ formId: _formId, ...flow }) => flow);
    return { specs, flows: cleanedFlows };
}

/**
 * 读目录真源：
 *   · `<home>/flow/index.json` 存在 → 读 index + 每条 flow / 规范（校验）；v2 布局顺带转 v3 落盘；
 *   · 否则（首次 / 旧版）：旧 flows.json → 拆成目录（留 .bak），没有旧配置 → 默认目录。
 * 返回 migrated（本次是不是做了旧配置 / 旧布局迁移），供装配层把迁移结果顺手落回填。
 */
export async function readFlowCatalog(home: string): Promise<{ catalog: FlowCatalog; migrated: boolean }> {
    const root = join(home, FLOW_DIR);
    const indexPath = join(root, FLOW_INDEX_FILE);
    if (await exists(indexPath)) {
        let doc: Record<string, unknown>;
        try {
            doc = JSON.parse(await readFile(indexPath, 'utf8')) as Record<string, unknown>;
        } catch {
            return { catalog: defaultFlowCatalog(), migrated: false };
        }
        // v2 布局（workForms + specs/<flowId>/flow.json）→ 转 v3
        if (Array.isArray(doc['workForms']) && !Array.isArray(doc['specs'])) {
            const converted = await convertV2Layout(root, doc);
            if (converted !== undefined) {
                try {
                    validateCatalog(converted);
                    await writeFlowCatalog(home, converted);
                    return { catalog: converted, migrated: true };
                } catch {
                    return { catalog: defaultFlowCatalog(), migrated: false };
                }
            }
        }
        const flowIds = Array.isArray(doc['flows']) ? doc['flows'].filter((id): id is string => typeof id === 'string') : [];
        const flows: FlowDef[] = [];
        for (const id of flowIds) {
            const flow = await readFlowFile(root, id);
            if (flow !== undefined) flows.push(flow);
        }
        const specIds = Array.isArray(doc['specs']) ? doc['specs'].filter((id): id is string => typeof id === 'string') : [];
        const specs: WorkSpecDef[] = [];
        for (const id of specIds) {
            try {
                const raw = JSON.parse(await readFile(join(root, 'specs', id, 'spec.json'), 'utf8')) as Record<string, unknown>;
                const spec = normalizeSpec({ ...raw, id });
                if (spec !== undefined && spec.flows.every((flowId) => flows.some((flow) => flow.id === flowId))) {
                    specs.push(spec);
                }
            } catch {
                /* 缺文件的规范丢掉（不让一条坏文件拖垮整个启动） */
            }
        }
        const catalog: FlowCatalog = { specs, flows };
        try {
            validateCatalog(catalog);
            return { catalog, migrated: false };
        } catch {
            return { catalog: defaultFlowCatalog(), migrated: false };
        }
    }
    // 首次：旧 flows.json → 目录；没有 → 默认目录
    const legacyPath = join(home, LEGACY_FLOWS_FILE);
    const legacy = (await exists(legacyPath)) ? await readLegacyFlows(home) : undefined;
    const catalog: FlowCatalog = legacy === undefined ? defaultFlowCatalog() : legacyToCatalog(legacy);
    try {
        validateCatalog(catalog);
    } catch {
        const fallback = defaultFlowCatalog();
        await writeFlowCatalog(home, fallback);
        return { catalog: fallback, migrated: false };
    }
    if (legacy !== undefined && !(await exists(`${legacyPath}.bak`))) {
        await copyFile(legacyPath, `${legacyPath}.bak`, constants.COPYFILE_EXCL).catch(() => undefined);
    }
    await writeFlowCatalog(home, catalog);
    return { catalog, migrated: legacy !== undefined };
}

export async function writeFlowCatalog(home: string, catalog: FlowCatalog): Promise<void> {
    validateCatalog(catalog);
    const root = join(home, FLOW_DIR);
    await mkdir(root, { recursive: true });
    for (const flow of catalog.flows) {
        const dir = join(root, 'flows', flow.id);
        await mkdir(dir, { recursive: true });
        await atomicWrite(join(dir, 'flow.json'), `${JSON.stringify(flow, null, 2)}\n`);
    }
    for (const spec of catalog.specs) {
        const dir = join(root, 'specs', spec.id);
        await mkdir(dir, { recursive: true });
        await atomicWrite(join(dir, 'spec.json'), `${JSON.stringify(spec, null, 2)}\n`);
    }
    const index: FlowIndexFile = {
        flows: catalog.flows.map((flow) => flow.id),
        specs: catalog.specs.map((spec) => spec.id),
    };
    await atomicWrite(join(root, FLOW_INDEX_FILE), `${JSON.stringify(index, null, 2)}\n`);
}

/** 全局设置（审批挡默认）：没有 / 损坏 → 默认 auto */
export async function readFlowSettings(home: string): Promise<FlowSettings> {
    try {
        const raw = JSON.parse(await readFile(join(home, FLOW_DIR, FLOW_SETTINGS_FILE), 'utf8')) as Record<string, unknown>;
        const mode = raw['approvalMode'];
        return { approvalMode: mode === 'human' ? 'human' : DEFAULT_APPROVAL_MODE };
    } catch {
        return { approvalMode: DEFAULT_APPROVAL_MODE };
    }
}

export async function saveFlowSettings(home: string, input: { approvalMode: ApprovalMode }): Promise<FlowSettings> {
    if (input.approvalMode !== 'auto' && input.approvalMode !== 'human') {
        fail('approvalMode 只能是 auto / human', 'flows/bad-settings');
    }
    const next: FlowSettings = { approvalMode: input.approvalMode };
    const root = join(home, FLOW_DIR);
    await mkdir(root, { recursive: true });
    await atomicWrite(join(root, FLOW_SETTINGS_FILE), `${JSON.stringify(next, null, 2)}\n`);
    return next;
}

/**
 * flow-loop 配置原文（`<home>/flow/flow-loop.json`；没有 / 损坏 → 空对象）。
 *
 * 只读写不校验：形状与缺省值归 `@diy-agent/flow-loop` 的 `normalizeFlowLoopSettings`（纯函数、可单测）；
 * 这里只是落盘口（与 flow settings 同目录，跟 `flows.source` 的目录约定一致）。
 */
export async function readFlowLoopConfig(home: string): Promise<Record<string, unknown>> {
    try {
        const raw = JSON.parse(await readFile(join(home, FLOW_DIR, FLOW_LOOP_SETTINGS_FILE), 'utf8')) as unknown;
        return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
            ? (raw as Record<string, unknown>)
            : {};
    } catch {
        return {};
    }
}

export async function saveFlowLoopConfig(home: string, value: Record<string, unknown>): Promise<void> {
    const root = join(home, FLOW_DIR);
    await mkdir(root, { recursive: true });
    await atomicWrite(join(root, FLOW_LOOP_SETTINGS_FILE), `${JSON.stringify(value, null, 2)}\n`);
}

function newFlowId(taken: Set<string>): string {
    for (let i = 0; i < 32; i += 1) {
        const id = `flow-${randomBytes(3).toString('hex')}`;
        if (!taken.has(id)) return id;
    }
    return `flow-${Date.now().toString(36)}`;
}

function newSpecId(taken: Set<string>): string {
    for (let i = 0; i < 32; i += 1) {
        const id = `spec-${randomBytes(3).toString('hex')}`;
        if (!taken.has(id)) return id;
    }
    return `spec-${Date.now().toString(36)}`;
}

/** 新建 / 修改一条工作流模板（内置 id 可改，保留 builtin / archived 标记） */
export async function saveFlow(
    home: string,
    input: { id?: string; name: string; steps: unknown },
): Promise<{ flow: FlowDef; catalog: FlowCatalog }> {
    const { catalog } = await readFlowCatalog(home);
    const name = nonEmpty(input.name, '模板名称', 'flows/bad-name');
    if (name.length > FLOW_NAME_MAX) fail(`模板名称过长（最多 ${FLOW_NAME_MAX} 字）`, 'flows/bad-name');
    const steps = normalizeStepsForSave(input.steps);
    const id =
        input.id === undefined ? newFlowId(new Set(catalog.flows.map((flow) => flow.id))) : nonEmpty(input.id, 'flow id', 'flows/bad-id');
    if (!isValidFlowId(id)) fail(`flow id 不合法：${id}（小写字母 / 数字 / 连字符）`, 'flows/bad-id');
    const existing = catalog.flows.find((flow) => flow.id === id);
    const next: FlowDef = {
        id,
        name,
        ...(existing?.builtin === true || isBuiltinFlowId(id) ? { builtin: true } : {}),
        ...(existing?.archived === true ? { archived: true } : {}),
        steps,
    };
    const flows = existing === undefined ? [...catalog.flows, next] : catalog.flows.map((flow) => (flow.id === id ? next : flow));
    const nextCatalog: FlowCatalog = { ...catalog, flows };
    await writeFlowCatalog(home, nextCatalog);
    return { flow: next, catalog: nextCatalog };
}

/** 新建 / 改名一个工作规范（flows = 规范包含的流 id；保留已有扩展字段） */
export async function saveWorkSpec(
    home: string,
    input: { id?: string; name: string; flows: string[] },
): Promise<{ spec: WorkSpecDef; catalog: FlowCatalog }> {
    const { catalog } = await readFlowCatalog(home);
    const name = nonEmpty(input.name, '规范名称', 'flows/bad-name');
    if (name.length > SPEC_NAME_MAX) fail(`规范名称过长（最多 ${SPEC_NAME_MAX} 字）`, 'flows/bad-name');
    const id =
        input.id === undefined
            ? newSpecId(new Set(catalog.specs.map((spec) => spec.id)))
            : nonEmpty(input.id, '工作规范 id', 'flows/bad-id');
    if (!isValidFlowId(id)) fail(`工作规范 id 不合法：${id}`, 'flows/bad-id');
    const existing = catalog.specs.find((spec) => spec.id === id);
    if (existing === undefined && catalog.specs.length >= 32) fail('工作规范太多（最多 32 个）', 'flows/bad-spec');
    const flowIds: string[] = [];
    for (const raw of input.flows) {
        const flowId = raw.trim();
        if (flowId === '' || flowIds.includes(flowId)) continue;
        if (!catalog.flows.some((flow) => flow.id === flowId)) fail(`工作流不存在：${flowId}`, 'flows/not-found');
        flowIds.push(flowId);
    }
    if (flowIds.length === 0) fail('工作规范至少要包含一条工作流', 'flows/bad-spec');
    const next: WorkSpecDef = {
        ...(existing === undefined ? {} : { ...existing }),
        id,
        name,
        ...(existing?.builtin === true || id === DEFAULT_SPEC_ID ? { builtin: true } : {}),
        flows: flowIds,
    };
    const specs = existing === undefined ? [...catalog.specs, next] : catalog.specs.map((spec) => (spec.id === id ? next : spec));
    const nextCatalog: FlowCatalog = { ...catalog, specs };
    await writeFlowCatalog(home, nextCatalog);
    return { spec: next, catalog: nextCatalog };
}

/** 删一个工作规范（内置规范 / 被项目引用由调用方先查并拦） */
export async function removeWorkSpec(home: string, id: string): Promise<FlowCatalog> {
    const { catalog } = await readFlowCatalog(home);
    const spec = catalog.specs.find((item) => item.id === id);
    if (spec === undefined) fail(`没有这个工作规范：${id}`, 'flows/not-found');
    if (spec.builtin === true || id === DEFAULT_SPEC_ID) fail('内置默认规范不能删除', 'flows/builtin');
    if (catalog.specs.length <= 1) fail('至少保留一个工作规范', 'flows/bad-spec');
    const nextCatalog: FlowCatalog = { ...catalog, specs: catalog.specs.filter((item) => item.id !== id) };
    await writeFlowCatalog(home, nextCatalog);
    return nextCatalog;
}

/** 恢复内置默认规范的内容（flows 列表回默认） */
export async function resetWorkSpec(home: string, id: string): Promise<FlowCatalog> {
    if (id !== DEFAULT_SPEC_ID) fail('只有内置默认规范可以恢复默认', 'flows/not-builtin');
    const { catalog } = await readFlowCatalog(home);
    const def = defaultFlowCatalog().specs.find((spec) => spec.id === id);
    if (def === undefined) fail(`没有这个内置规范：${id}`, 'flows/not-found');
    const existing = catalog.specs.find((spec) => spec.id === id);
    const next: WorkSpecDef = {
        ...(existing === undefined ? {} : existing),
        ...def,
        flows: def.flows.filter((flowId) => catalog.flows.some((flow) => flow.id === flowId)),
    };
    const specs = existing === undefined ? [next, ...catalog.specs] : catalog.specs.map((spec) => (spec.id === id ? next : spec));
    const nextCatalog: FlowCatalog = { ...catalog, specs };
    await writeFlowCatalog(home, nextCatalog);
    return nextCatalog;
}

/** 归档 / 取消归档一条工作流（不删定义；旧批仍可解析） */
export async function archiveFlow(home: string, id: string, archived = true): Promise<FlowCatalog> {
    const { catalog } = await readFlowCatalog(home);
    if (!catalog.flows.some((flow) => flow.id === id)) fail(`没有这个工作流：${id}`, 'flows/not-found');
    // 取消归档必须真的把 archived 键摘掉（此前写成「展开原对象」→ archived:true 原样留下，取消归档不生效）
    const flows = catalog.flows.map((flow) => {
        if (flow.id !== id) return flow;
        if (archived) return { ...flow, archived: true };
        const { archived: _removed, ...rest } = flow;
        return rest;
    });
    const nextCatalog: FlowCatalog = { ...catalog, flows };
    await writeFlowCatalog(home, nextCatalog);
    return nextCatalog;
}

/** 取消归档（archiveFlow 的 shorthand） */
export async function unarchiveFlow(home: string, id: string): Promise<FlowCatalog> {
    return archiveFlow(home, id, false);
}

/** 把内置示范 flow 模板恢复成默认内容（自定义模板不支持） */
export async function resetFlow(home: string, id: string): Promise<FlowCatalog> {
    const { catalog } = await readFlowCatalog(home);
    if (!isBuiltinFlowId(id)) fail('只有内置示范 flow 模板可以恢复默认', 'flows/not-builtin');
    const def = defaultFlowCatalog().flows.find((flow) => flow.id === id);
    if (def === undefined) fail(`没有这个内置 flow 模板：${id}`, 'flows/not-found');
    const existing = catalog.flows.find((flow) => flow.id === id);
    const next: FlowDef = {
        ...def,
        ...(existing?.archived === true ? { archived: true } : {}),
    };
    const flows = existing === undefined ? [...catalog.flows, next] : catalog.flows.map((flow) => (flow.id === id ? next : flow));
    const nextCatalog: FlowCatalog = { ...catalog, flows };
    await writeFlowCatalog(home, nextCatalog);
    return nextCatalog;
}

export interface FlowSourceFile {
    /** `<home>/flow/` 下的相对路径（`index.json` / `flows/dev/flow.json` …） */
    path: string;
    content: string;
}

/** 配置页「源码」视图：实际落盘文件的原文（v3 布局的几类文件，按路径排序） */
export async function readFlowSource(home: string): Promise<FlowSourceFile[]> {
    // 先确保默认目录已落盘（首次打开配置页源码视图时也能看到真实文件，而不是空列表）
    await readFlowCatalog(home);
    const root = join(home, FLOW_DIR);
    const files: FlowSourceFile[] = [];
    const add = async (rel: string): Promise<void> => {
        try {
            const content = await readFile(join(root, rel), 'utf8');
            files.push({ path: rel, content });
        } catch {
            /* 文件不存在就跳过 */
        }
    };
    await add(FLOW_INDEX_FILE);
    await add(FLOW_SETTINGS_FILE);
    const list = async (dir: string): Promise<string[]> => {
        try {
            return (await readdir(join(root, dir))).filter((name) => !name.startsWith('.')).sort();
        } catch {
            return [];
        }
    };
    for (const id of await list('flows')) {
        await add(join('flows', id, 'flow.json'));
    }
    for (const id of await list('specs')) {
        await add(join('specs', id, 'spec.json'));
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
}
