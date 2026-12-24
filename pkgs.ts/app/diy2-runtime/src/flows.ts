// flows.ts —— 工作形式 / 工作流定义与存储（目录真源 `<home>/flow/`，批 24 定稿 §2.1）。
//
// 为什么真源是文件目录：全局配置不属于某个库的状态；目录里每条 flow 还能带自己的扩展文件
// （`flow/specs/<flowId>/` 预留给该 flow 的脚本 / 其它扩展）。形状在 @diy-agent/protocol。
//
// 布局：
//   <home>/flow/index.json                 { workForms: [{id,name}], flows: [有序 flowId] }
//   <home>/flow/specs/<flowId>/flow.json   FlowDef（id / name / formId / builtin / archived / steps）
//
// 兼容（迁移 142 时代）：首次读到旧 `<home>/flows.json`（scopes / types / flows）自动拆成目录
// （scopes→workForms、scope→formId、types 丢弃，回填靠调用方读旧文件），留一份 flows.json.bak。
//
// 内置：示范 flow 模板 dev / bug 可改、不可删，可恢复默认；flow 只能归档（archived）不能删；
// 工作形式有 flow 引用时不能删（项目引用由调用方在 DB 里查了再拦 —— 这里不认识数据库）。

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile, copyFile, constants } from 'node:fs/promises';
import { join } from 'node:path';

import type { FlowCatalog, FlowDef, FlowStepDef, LegacyFlowsConfig, WorkFormDef } from '@diy-agent/protocol';
import {
    defaultFlowCatalog,
    isBuiltinFlowId,
    isValidFlowId,
    legacyToCatalog,
    parseLegacyFlowsConfig,
} from '@diy-agent/protocol';

export const FLOW_DIR = 'flow';
export const FLOW_INDEX_FILE = 'index.json';
export const LEGACY_FLOWS_FILE = 'flows.json';

const FLOW_NAME_MAX = 80;
const STEP_ID_MAX = 48;
const WORK_FORM_NAME_MAX = 40;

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

function validateCatalog(catalog: FlowCatalog): void {
    if (catalog.workForms.length === 0) fail('至少保留一个工作形式', 'flows/bad-catalog');
    const formSeen = new Set<string>();
    for (const form of catalog.workForms) {
        if (!isValidFlowId(form.id) || form.name.trim() === '' || formSeen.has(form.id)) {
            fail(`工作形式 id / 名称不合法或重复：${form.id || '(空)'}`, 'flows/bad-catalog');
        }
        formSeen.add(form.id);
    }
    const flowSeen = new Set<string>();
    for (const flow of catalog.flows) {
        if (!isValidFlowId(flow.id) || flow.name.trim() === '' || flowSeen.has(flow.id)) {
            fail(`flow id / 名称不合法或重复：${flow.id || '(空)'}`, 'flows/bad-catalog');
        }
        if (!formSeen.has(flow.formId)) fail(`flow ${flow.id} 的工作形式不存在：${flow.formId}`, 'flows/bad-catalog');
        flowSeen.add(flow.id);
        normalizeSteps(flow.steps);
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

/**
 * 读目录真源：
 *   · `<home>/flow/index.json` 存在 → 读 index + 每条 spec（校验）；
 *   · 否则（首次 / 旧版）：旧 flows.json → 拆成目录（留 .bak），没有旧配置 → 默认目录。
 * 返回 migrated（本次是不是做了旧配置迁移），供装配层把迁移结果顺手落回填。
 */
export async function readFlowCatalog(home: string): Promise<{ catalog: FlowCatalog; migrated: boolean }> {
    const root = join(home, FLOW_DIR);
    const indexPath = join(root, FLOW_INDEX_FILE);
    if (await exists(indexPath)) {
        let index: unknown;
        try {
            index = JSON.parse(await readFile(indexPath, 'utf8'));
        } catch {
            return { catalog: defaultFlowCatalog(), migrated: false };
        }
        const doc = index as { workForms?: unknown; flows?: unknown };
        const workForms = Array.isArray(doc.workForms)
            ? doc.workForms.filter((item): item is WorkFormDef => typeof item === 'object' && item !== null)
            : [];
        const ids = Array.isArray(doc.flows) ? doc.flows.filter((id): id is string => typeof id === 'string') : [];
        const flows: FlowDef[] = [];
        for (const id of ids) {
            try {
                const flow = JSON.parse(await readFile(join(root, 'specs', id, 'flow.json'), 'utf8')) as FlowDef;
                flows.push(flow);
            } catch {
                /* 缺 spec 的 flow 丢掉（不让一条坏文件拖垮整个启动） */
            }
        }
        const catalog: FlowCatalog = {
            workForms: workForms.map((form) => ({ id: String(form.id ?? ''), name: String(form.name ?? '') })),
            flows: flows.map((flow) => ({
                id: String(flow.id ?? ''),
                name: String(flow.name ?? ''),
                formId: String(flow.formId ?? ''),
                ...(flow.builtin === true ? { builtin: true } : {}),
                ...(flow.archived === true ? { archived: true } : {}),
                steps: Array.isArray(flow.steps) ? flow.steps : [],
            })),
        };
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
        const dir = join(root, 'specs', flow.id);
        await mkdir(dir, { recursive: true });
        await atomicWrite(join(dir, 'flow.json'), `${JSON.stringify(flow, null, 2)}\n`);
    }
    await atomicWrite(
        join(root, FLOW_INDEX_FILE),
        `${JSON.stringify({ workForms: catalog.workForms, flows: catalog.flows.map((flow) => flow.id) }, null, 2)}\n`,
    );
}

function newFlowId(taken: Set<string>): string {
    for (let i = 0; i < 32; i += 1) {
        const id = `flow-${randomBytes(3).toString('hex')}`;
        if (!taken.has(id)) return id;
    }
    return `flow-${Date.now().toString(36)}`;
}

function newWorkFormId(taken: Set<string>): string {
    for (let i = 0; i < 32; i += 1) {
        const id = `form-${randomBytes(3).toString('hex')}`;
        if (!taken.has(id)) return id;
    }
    return `form-${Date.now().toString(36)}`;
}

/** 新建 / 修改一条工作流模板（内置 id 可改，保留 builtin / archived 标记） */
export async function saveFlow(
    home: string,
    input: { id?: string; name: string; formId: string; steps: unknown },
): Promise<{ flow: FlowDef; catalog: FlowCatalog }> {
    const { catalog } = await readFlowCatalog(home);
    const name = nonEmpty(input.name, '模板名称', 'flows/bad-name');
    if (name.length > FLOW_NAME_MAX) fail(`模板名称过长（最多 ${FLOW_NAME_MAX} 字）`, 'flows/bad-name');
    const formId = nonEmpty(input.formId, '工作形式', 'flows/bad-form');
    if (!catalog.workForms.some((form) => form.id === formId)) fail(`工作形式不存在：${formId}`, 'flows/bad-form');
    const steps = normalizeStepsForSave(input.steps);
    const id = input.id === undefined ? newFlowId(new Set(catalog.flows.map((flow) => flow.id))) : nonEmpty(input.id, 'flow id', 'flows/bad-id');
    if (!isValidFlowId(id)) fail(`flow id 不合法：${id}（小写字母 / 数字 / 连字符）`, 'flows/bad-id');
    const existing = catalog.flows.find((flow) => flow.id === id);
    const next: FlowDef = {
        id,
        name,
        formId,
        ...(existing?.builtin === true || isBuiltinFlowId(id) ? { builtin: true } : {}),
        ...(existing?.archived === true ? { archived: true } : {}),
        steps,
    };
    const flows = existing === undefined ? [...catalog.flows, next] : catalog.flows.map((flow) => (flow.id === id ? next : flow));
    const nextCatalog: FlowCatalog = { ...catalog, flows };
    await writeFlowCatalog(home, nextCatalog);
    return { flow: next, catalog: nextCatalog };
}

/** 新建 / 改名一个工作形式 */
export async function saveWorkForm(
    home: string,
    input: { id?: string; name: string },
): Promise<{ workForm: WorkFormDef; catalog: FlowCatalog }> {
    const { catalog } = await readFlowCatalog(home);
    const name = nonEmpty(input.name, '工作形式名称', 'flows/bad-name');
    if (name.length > WORK_FORM_NAME_MAX) fail(`工作形式名称过长（最多 ${WORK_FORM_NAME_MAX} 字）`, 'flows/bad-name');
    const id = input.id === undefined ? newWorkFormId(new Set(catalog.workForms.map((form) => form.id))) : nonEmpty(input.id, '工作形式 id', 'flows/bad-id');
    if (!isValidFlowId(id)) fail(`工作形式 id 不合法：${id}`, 'flows/bad-id');
    const existing = catalog.workForms.find((form) => form.id === id);
    if (existing === undefined && catalog.workForms.length >= 32) fail('工作形式太多（最多 32 个）', 'flows/bad-form');
    const next: WorkFormDef = { id, name };
    const workForms = existing === undefined ? [...catalog.workForms, next] : catalog.workForms.map((form) => (form.id === id ? next : form));
    const nextCatalog: FlowCatalog = { ...catalog, workForms };
    await writeFlowCatalog(home, nextCatalog);
    return { workForm: next, catalog: nextCatalog };
}

/** 删一个工作形式：还有 flow 引用 → 拒（项目引用由调用方先查） */
export async function removeWorkForm(home: string, id: string): Promise<FlowCatalog> {
    const { catalog } = await readFlowCatalog(home);
    if (!catalog.workForms.some((form) => form.id === id)) fail(`没有这个工作形式：${id}`, 'flows/not-found');
    const bound = catalog.flows.find((flow) => flow.formId === id);
    if (bound !== undefined) fail(`工作形式 ${id} 下还有工作流（${bound.name}），先移走或归档后再删`, 'flows/in-use');
    if (catalog.workForms.length <= 1) fail('至少保留一个工作形式', 'flows/bad-form');
    const nextCatalog: FlowCatalog = { ...catalog, workForms: catalog.workForms.filter((form) => form.id !== id) };
    await writeFlowCatalog(home, nextCatalog);
    return nextCatalog;
}

/** 归档 / 取消归档一条工作流（不删定义；旧批仍可解析） */
export async function archiveFlow(home: string, id: string, archived = true): Promise<FlowCatalog> {
    const { catalog } = await readFlowCatalog(home);
    if (!catalog.flows.some((flow) => flow.id === id)) fail(`没有这个工作流：${id}`, 'flows/not-found');
    const flows = catalog.flows.map((flow) => (flow.id === id ? { ...flow, ...(archived ? { archived: true } : { archived: undefined }) } : flow));
    const cleaned = flows.map((flow) => {
        if (flow.archived !== undefined) return flow;
        const { archived: _archived, ...rest } = flow;
        return rest;
    });
    const nextCatalog: FlowCatalog = { ...catalog, flows: cleaned };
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
