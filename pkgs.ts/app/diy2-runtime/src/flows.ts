// flows.ts —— 全局 flow 模板 / 批次类型的定义与存储（`<home>/flows.json`）。
//
// 职责只到「文件读写 + 校验 + 内置保护」：
//   · 形状（FlowDef / FlowsConfig）在 @diy-agent/protocol（中立契约包）；
//   · 纯判据（默认配置 / 归一 / 批的 flow 派生 / 验收闸门）在 @diy-agent/work（纯函数）；
//   · 这里读写 `<home>/flows.json`（仿 loop-modes.ts：实例配置，不是房间数据，手动改文件也认）。
//
// 内置：类型 dev / bug / chat 不可删；示范 flow 模板 dev / bug 可改、不可删，可恢复默认。
// 改模板后已开批**跟随最新模板**（批上只存打勾态，不存步骤快照）。

import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { BatchTypeDef, FlowDef, FlowStepDef, FlowsConfig } from '@diy-agent/protocol';
import {
    defaultFlowsConfig,
    isBuiltinBatchTypeId,
    isBuiltinFlowId,
    isValidFlowId,
    parseFlowsConfig,
} from '@diy-agent/work';

export const FLOWS_FILE = 'flows.json';

const FLOW_NAME_MAX = 80;
const STEP_ID_MAX = 48;

/** 读 `<home>/flows.json`：不存在 → 写一份默认配置并返回它；损坏 → 回默认（不阻塞启动） */
export async function readFlows(home: string): Promise<FlowsConfig> {
    let raw: string;
    try {
        raw = await readFile(join(home, FLOWS_FILE), 'utf8');
    } catch {
        const fallback = defaultFlowsConfig();
        await writeFlows(home, fallback).catch(() => undefined);
        return fallback;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return defaultFlowsConfig();
    }
    return parseFlowsConfig(parsed) ?? defaultFlowsConfig();
}

export async function writeFlows(home: string, config: FlowsConfig): Promise<void> {
    await writeFile(join(home, FLOWS_FILE), `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function nonEmpty(value: string, what: string): string {
    const text = value.trim();
    if (text === '') throw new Error(`${what}不能为空`, { cause: { code: 'flows/bad-input' } });
    return text;
}

function newFlowId(taken: Set<string>): string {
    for (let i = 0; i < 32; i += 1) {
        const id = `flow-${randomBytes(3).toString('hex')}`;
        if (!taken.has(id)) return id;
    }
    return `flow-${Date.now().toString(36)}`;
}

function newTypeId(taken: Set<string>): string {
    for (let i = 0; i < 32; i += 1) {
        const id = `type-${randomBytes(3).toString('hex')}`;
        if (!taken.has(id)) return id;
    }
    return `type-${Date.now().toString(36)}`;
}

/** 校验并归一一份步骤清单（RPC 入参是 unknown 形状，别信它） */
export function normalizeSteps(raw: unknown): FlowStepDef[] {
    if (!Array.isArray(raw)) throw new Error('steps 要是数组', { cause: { code: 'flows/bad-steps' } });
    const steps: FlowStepDef[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'object' || item === null) throw new Error('step 必须是对象', { cause: { code: 'flows/bad-steps' } });
        const row = item as Record<string, unknown>;
        const id = typeof row['id'] === 'string' ? row['id'].trim() : '';
        const title = typeof row['title'] === 'string' ? row['title'].trim() : '';
        if (!isValidFlowId(id) || id.length > STEP_ID_MAX) {
            throw new Error(`步骤 id 不合法：${id || '(空)'}（小写字母 / 数字 / 连字符）`, { cause: { code: 'flows/bad-steps' } });
        }
        if (seen.has(id)) throw new Error(`步骤 id 重复：${id}`, { cause: { code: 'flows/bad-steps' } });
        if (title === '') throw new Error(`步骤「${id}」缺 title`, { cause: { code: 'flows/bad-steps' } });
        seen.add(id);
        const hint = typeof row['hint'] === 'string' ? row['hint'].trim() : '';
        steps.push({ id, title, ...(hint === '' ? {} : { hint }) });
    }
    return steps;
}

function validateSteps(steps: FlowStepDef[]): FlowStepDef[] {
    if (steps.length === 0) throw new Error('flow 模板至少要有一个步骤', { cause: { code: 'flows/bad-steps' } });
    const seen = new Set<string>();
    for (const step of steps) {
        if (!isValidFlowId(step.id)) throw new Error(`步骤 id 不合法：${step.id}`, { cause: { code: 'flows/bad-steps' } });
        if (seen.has(step.id)) throw new Error(`步骤 id 重复：${step.id}`, { cause: { code: 'flows/bad-steps' } });
        if (step.title.trim() === '') throw new Error(`步骤「${step.id}」缺 title`, { cause: { code: 'flows/bad-steps' } });
        seen.add(step.id);
    }
    return steps.map((step) => ({
        id: step.id,
        title: step.title.trim(),
        ...(step.hint === undefined || step.hint.trim() === '' ? {} : { hint: step.hint.trim() }),
    }));
}

/**
 * 新建 / 修改一个 flow 模板。
 *   · 不给 id = 新建（服务端发 `flow-xxxxxx`）；给 id = 改已有（内置 id 可改，保留 builtin 标记）；
 *   · scope 必须是配置里已有的 scope。
 */
export async function saveFlow(
    home: string,
    input: { id?: string; name: string; scope: string; steps: unknown },
): Promise<{ flow: FlowDef; config: FlowsConfig }> {
    const config = await readFlows(home);
    const name = nonEmpty(input.name, '模板名称');
    if (name.length > FLOW_NAME_MAX) throw new Error(`模板名称过长（最多 ${FLOW_NAME_MAX} 字）`, { cause: { code: 'flows/bad-name' } });
    const scope = nonEmpty(input.scope, 'scope');
    if (!config.scopes.some((item) => item.id === scope)) throw new Error(`scope 不存在：${scope}`, { cause: { code: 'flows/bad-scope' } });
    const steps = validateSteps(normalizeSteps(input.steps));
    const id =
        input.id === undefined
            ? newFlowId(new Set(config.flows.map((flow) => flow.id)))
            : nonEmpty(input.id, 'flow id');
    if (!isValidFlowId(id)) throw new Error(`flow id 不合法：${id}（小写字母 / 数字 / 连字符）`, { cause: { code: 'flows/bad-id' } });
    const existing = config.flows.find((flow) => flow.id === id);
    const next: FlowDef = {
        id,
        name,
        scope,
        ...(existing?.builtin === true || isBuiltinFlowId(id) ? { builtin: true } : {}),
        steps,
    };
    const flows = existing === undefined ? [...config.flows, next] : config.flows.map((flow) => (flow.id === id ? next : flow));
    const nextConfig: FlowsConfig = { ...config, flows };
    await writeFlows(home, nextConfig);
    return { flow: next, config: nextConfig };
}

/** 删一个自定义 flow 模板；内置模板不可删；被批次类型引用时拒绝（先解绑） */
export async function removeFlow(home: string, id: string): Promise<FlowsConfig> {
    const config = await readFlows(home);
    if (isBuiltinFlowId(id)) throw new Error('内置示范 flow 模板不可删除（可修改 / 恢复默认）', { cause: { code: 'flows/builtin' } });
    if (!config.flows.some((flow) => flow.id === id)) throw new Error(`没有这个 flow 模板：${id}`, { cause: { code: 'flows/not-found' } });
    const bound = config.types.find((type) => type.flowId === id);
    if (bound !== undefined) throw new Error(`flow 模板 ${id} 被批次类型「${bound.name}」引用，先改绑再删`, { cause: { code: 'flows/in-use' } });
    const nextConfig: FlowsConfig = { ...config, flows: config.flows.filter((flow) => flow.id !== id) };
    await writeFlows(home, nextConfig);
    return nextConfig;
}

/** 把内置示范 flow 模板恢复成默认内容（自定义模板不支持） */
export async function resetFlow(home: string, id: string): Promise<FlowsConfig> {
    const config = await readFlows(home);
    if (!isBuiltinFlowId(id)) throw new Error('只有内置示范 flow 模板可以恢复默认', { cause: { code: 'flows/not-builtin' } });
    const def = defaultFlowsConfig().flows.find((flow) => flow.id === id);
    if (def === undefined) throw new Error(`没有这个内置 flow 模板：${id}`, { cause: { code: 'flows/not-found' } });
    const nextConfig: FlowsConfig = {
        ...config,
        flows: config.flows.map((flow) => (flow.id === id ? def : flow)),
    };
    await writeFlows(home, nextConfig);
    return nextConfig;
}

/**
 * 新建 / 修改一个批次类型（内置类型可改名 / 改绑 flow，不可删）。
 * `flowId: null` = 无 flow（如普通聊天）。
 */
export async function saveType(
    home: string,
    input: { id?: string; name: string; flowId: string | null },
): Promise<{ type: BatchTypeDef; config: FlowsConfig }> {
    const config = await readFlows(home);
    const name = nonEmpty(input.name, '类型名称');
    if (name.length > FLOW_NAME_MAX) throw new Error(`类型名称过长（最多 ${FLOW_NAME_MAX} 字）`, { cause: { code: 'flows/bad-name' } });
    if (input.flowId !== null && !config.flows.some((flow) => flow.id === input.flowId)) {
        throw new Error(`flow 模板不存在：${input.flowId}`, { cause: { code: 'flows/not-found' } });
    }
    const id =
        input.id === undefined ? newTypeId(new Set(config.types.map((type) => type.id))) : nonEmpty(input.id, '类型 id');
    if (!isValidFlowId(id)) throw new Error(`类型 id 不合法：${id}（小写字母 / 数字 / 连字符）`, { cause: { code: 'flows/bad-id' } });
    const existing = config.types.find((type) => type.id === id);
    const next: BatchTypeDef = {
        id,
        name,
        flowId: input.flowId,
        ...(existing?.builtin === true || isBuiltinBatchTypeId(id) ? { builtin: true } : {}),
    };
    const types = existing === undefined ? [...config.types, next] : config.types.map((type) => (type.id === id ? next : type));
    const nextConfig: FlowsConfig = { ...config, types };
    await writeFlows(home, nextConfig);
    return { type: next, config: nextConfig };
}

/** 删一个自定义批次类型；内置类型不可删 */
export async function removeType(home: string, id: string): Promise<FlowsConfig> {
    const config = await readFlows(home);
    if (isBuiltinBatchTypeId(id)) throw new Error('内置批次类型不可删除', { cause: { code: 'flows/builtin' } });
    if (!config.types.some((type) => type.id === id)) throw new Error(`没有这个批次类型：${id}`, { cause: { code: 'flows/not-found' } });
    const nextConfig: FlowsConfig = { ...config, types: config.types.filter((type) => type.id !== id) };
    await writeFlows(home, nextConfig);
    return nextConfig;
}
