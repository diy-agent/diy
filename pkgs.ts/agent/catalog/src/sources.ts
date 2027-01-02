// sources.ts — 多来源加载：config.yaml 的 `sources` 列表 → 合并后的 provider 规格 + 每个来源的状态。
//
// 口径（docs/plans/2026-12-29-model-sources.md §3）：
//   · 所有来源统一 models.dev 格式（providerId → { id, env, npm, api, name, doc, models }）；
//   · 内置来源两个：`models.dev`（URL，缓存 `sources/models.dev.json`，缺缓存回退包内 bundled）
//     与 `custom`（本地 `sources/custom.json`，缺文件 = 空集）；config 同 id 条目覆盖内置条目字段；
//   · **不同来源之间不允许同名 provider**：默认 models.dev 最高优先（其它来源与它同名 → 不采用 + 报错）；
//     两个非 models.dev 来源同名同样不采用后到者（先到者 = 内置 custom 先于导入来源 / config 顺序）；
//   · 单来源 / 单 provider 出错**不阻断**其它来源：错误进该来源 `issues`（能定位到 provider 就带 providerId），
//     状态变 `error`，不抛异常；
//   · `enabled: false` 的来源跳过（状态 `disabled`），不提供任何 provider、也不参与同名判定。

import { existsSync, statSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { bundledSnapshotPath, SOURCE_URL } from '@diy-agent/models-dev-snapshot';
import { loadConfig } from './config-file.js';
import { CUSTOM_SOURCE_ID, MODELS_DEV_SOURCE_ID, SOURCE_ID_PATTERN, sourceFilePath } from './paths.js';
import type { RawSpecProvider } from './raw.js';
import type { CatalogOptions } from './types.js';

/** 一条来源级 / provider 级错误（不静默吞：经 SourceStatus 给到 UI） */
export interface SourceIssue {
    /** 能定位到 provider 就带（同名冲突 / provider 字段类型错）；整份 JSON 解析失败等没有 */
    readonly providerId?: string;
    readonly message: string;
}

export type SourceState = 'ok' | 'disabled' | 'error';
export type SourceOrigin = 'cache' | 'bundled' | 'file';

/** 来源里一个 provider 的摘要（配置页的 provider 树用；不包含整份模型规格） */
export interface SourceProviderInfo {
    readonly providerId: string;
    readonly name?: string;
    readonly modelCount: number;
    /** adopted = 采纳进目录；duplicate = 同名被剔除；invalid = 字段校验失败 */
    readonly state: 'adopted' | 'duplicate' | 'invalid';
    readonly issue?: string;
}

/** 一个来源的加载状态（`listSources` / `models.config.sources` 回包） */
export interface SourceStatus {
    readonly id: string;
    /** 内置来源（models.dev / custom）—— config 只能覆盖字段或禁用，不能改名 */
    readonly builtin: boolean;
    readonly enabled: boolean;
    /** URL 来源的地址 */
    readonly url?: string;
    /** 实际读 / 缓存的文件（绝对路径） */
    readonly file?: string;
    readonly state: SourceState;
    readonly origin?: SourceOrigin;
    /** 采纳进目录的 provider 数（被同名冲突 / 校验失败剔除的不算） */
    readonly providerCount: number;
    readonly issues: readonly SourceIssue[];
    /** 来源里每个 provider 的摘要（树形展示用；按文件里的出现顺序） */
    readonly providers: readonly SourceProviderInfo[];
    /** 数据文件 mtime（epoch ms） */
    readonly updatedAt?: number;
}

/** 合并后的规格层：providerId → 规格 + 来源 → provider 的归属 */
export interface SpecLayer {
    readonly providers: Readonly<Record<string, RawSpecProvider>>;
    readonly sourceOf: Readonly<Record<string, string>>;
    readonly sources: readonly SourceStatus[];
}

interface EffectiveSource {
    readonly id: string;
    readonly builtin: boolean;
    readonly url?: string;
    readonly file?: string;
    readonly enabled: boolean;
}

interface SourceConfigError {
    readonly id: string;
    readonly message: string;
}

// ── 来源列表（config.sources ⊕ 内置来源）──────────────────────────

/**
 * 生效来源表：内置来源在前（`models.dev` 永远第一 = 最高优先，`custom` 第二），
 * config 新增的来源按 config 顺序在后。config 同 id 条目覆盖内置条目字段（位置不变）。
 */
export function resolveSources(rawSources: unknown): { sources: EffectiveSource[]; errors: SourceConfigError[] } {
    const builtins: EffectiveSource[] = [
        { id: MODELS_DEV_SOURCE_ID, builtin: true, url: SOURCE_URL, enabled: true },
        { id: CUSTOM_SOURCE_ID, builtin: true, file: 'sources/custom.json', enabled: true },
    ];
    const errors: SourceConfigError[] = [];
    if (rawSources === undefined || rawSources === null) return { sources: builtins, errors };
    if (!Array.isArray(rawSources)) {
        errors.push({ id: 'sources', message: 'config.yaml 的 sources 必须是数组（[ { id, url?, file?, enabled? } ]）' });
        return { sources: builtins, errors };
    }
    const order: EffectiveSource[] = [...builtins];
    const byId = new Map<string, number>(builtins.map((src, index) => [src.id, index]));
    const configured = new Set<string>();
    rawSources.forEach((raw, index) => {
        if (!isRecord(raw)) {
            errors.push({ id: `<sources[${String(index)}]>`, message: `config.yaml 的 sources[${String(index)}] 必须是对象` });
            return;
        }
        const rawId = raw['id'];
        const label = typeof rawId === 'string' && rawId.trim() !== '' ? rawId.trim() : `<sources[${String(index)}]>`;
        if (typeof rawId !== 'string' || !SOURCE_ID_PATTERN.test(rawId.trim())) {
            errors.push({
                id: label,
                message: `来源 "${label}" 的 id 不合法（要字母数字开头，只含字母数字 + . _ -）`,
            });
            return;
        }
        const id = rawId.trim();
        if (configured.has(id)) {
            errors.push({ id, message: `来源 id "${id}" 在 sources 里重复了（只认第一条）` });
            return;
        }
        const url = raw['url'];
        const file = raw['file'];
        const enabled = raw['enabled'];
        if (url !== undefined && (typeof url !== 'string' || url.trim() === '')) {
            errors.push({ id, message: `来源 "${id}" 的 url 必须是非空字符串` });
            return;
        }
        if (file !== undefined && (typeof file !== 'string' || file.trim() === '')) {
            errors.push({ id, message: `来源 "${id}" 的 file 必须是非空字符串` });
            return;
        }
        if (enabled !== undefined && typeof enabled !== 'boolean') {
            errors.push({ id, message: `来源 "${id}" 的 enabled 必须是布尔` });
            return;
        }
        const index_ = byId.get(id);
        if (index_ !== undefined) {
            // 覆盖内置来源的字段（位置不变）
            const base = order[index_]!;
            let nextUrl = typeof url === 'string' ? url.trim() : base.url;
            let nextFile = typeof file === 'string' ? file.trim() : base.file;
            // 换了类型（url ↔ file）就把另一种清掉
            if (typeof url === 'string' && file === undefined) nextFile = undefined;
            if (typeof file === 'string' && url === undefined) nextUrl = undefined;
            order[index_] = {
                id,
                builtin: base.builtin,
                ...(nextUrl === undefined ? {} : { url: nextUrl }),
                ...(nextFile === undefined ? {} : { file: nextFile }),
                enabled: typeof enabled === 'boolean' ? enabled : base.enabled,
            };
            configured.add(id);
            return;
        }
        if (url === undefined && file === undefined) {
            errors.push({ id, message: `来源 "${id}" 缺少 url 或 file（二选一）` });
            return;
        }
        if (typeof url === 'string' && typeof file === 'string') {
            errors.push({ id, message: `来源 "${id}" 同时给了 url 与 file（二选一）` });
            return;
        }
        configured.add(id);
        byId.set(id, order.length);
        order.push({
            id,
            builtin: false,
            ...(typeof url === 'string' ? { url: url.trim() } : {}),
            ...(typeof file === 'string' ? { file: file.trim() } : {}),
            enabled: typeof enabled === 'boolean' ? enabled : true,
        });
    });
    return { sources: order, errors };
}

// ── 加载 ─────────────────────────────────────────────────────────

interface LoadedProvider {
    readonly providerId: string;
    readonly spec: RawSpecProvider;
}

interface SourceLoad {
    readonly meta: EffectiveSource;
    readonly file?: string;
    readonly origin?: SourceOrigin;
    readonly updatedAt?: number;
    readonly providers: LoadedProvider[];
    readonly infos: SourceProviderInfo[];
    readonly issues: SourceIssue[];
}

/**
 * 读全部来源 → 规格层（provider 合并 + 同名冲突判定 + 每来源状态）。
 *
 * 不抛业务异常（来源坏掉 = 状态 error）；调用方拿到 `sources` 原样给 UI。
 */
export function loadSpecLayer(home: string, options: CatalogOptions | undefined, rawSources: unknown): SpecLayer {
    const { sources: effective, errors: configErrors } = resolveSources(rawSources);
    const loads = effective.map((meta) => loadOneSource(home, meta, options));
    const providers: Record<string, RawSpecProvider> = {};
    const sourceOf: Record<string, string> = {};
    const claimed = new Map<string, string>();
    const conflictIssues = new Map<string, SourceIssue[]>();
    const duplicates = new Map<string, Map<string, string>>();

    for (const load of loads) {
        if (!load.meta.enabled) continue;
        for (const item of load.providers) {
            const owner = claimed.get(item.providerId);
            if (owner !== undefined) {
                const who = owner === MODELS_DEV_SOURCE_ID ? '与默认 models.dev 同名' : `与来源 "${owner}" 同名`;
                const issue: SourceIssue = {
                    providerId: item.providerId,
                    message: `来源 "${load.meta.id}" 的 provider "${item.providerId}" ${who}，不采用`,
                };
                const bucket = conflictIssues.get(load.meta.id);
                if (bucket === undefined) conflictIssues.set(load.meta.id, [issue]);
                else bucket.push(issue);
                const dup = duplicates.get(load.meta.id);
                if (dup === undefined) duplicates.set(load.meta.id, new Map([[item.providerId, issue.message]]));
                else dup.set(item.providerId, issue.message);
                continue;
            }
            claimed.set(item.providerId, load.meta.id);
            providers[item.providerId] = item.spec;
            sourceOf[item.providerId] = load.meta.id;
        }
    }

    const adoptedCount = new Map<string, number>();
    for (const sourceId of Object.values(sourceOf)) {
        adoptedCount.set(sourceId, (adoptedCount.get(sourceId) ?? 0) + 1);
    }

    const statuses: SourceStatus[] = loads.map((load) => {
        const issues = [...load.issues, ...(conflictIssues.get(load.meta.id) ?? [])];
        const state: SourceState = !load.meta.enabled ? 'disabled' : issues.length > 0 ? 'error' : 'ok';
        const dup = duplicates.get(load.meta.id);
        const providerInfos = load.infos.map((info): SourceProviderInfo => {
            const dupMessage = dup?.get(info.providerId);
            if (dupMessage === undefined) return info;
            return { ...info, state: 'duplicate', issue: dupMessage };
        });
        return {
            id: load.meta.id,
            builtin: load.meta.builtin,
            enabled: load.meta.enabled,
            ...(load.meta.url === undefined ? {} : { url: load.meta.url }),
            ...(load.file === undefined ? {} : { file: load.file }),
            state,
            ...(load.origin === undefined ? {} : { origin: load.origin }),
            providerCount: adoptedCount.get(load.meta.id) ?? 0,
            issues,
            providers: providerInfos,
            ...(load.updatedAt === undefined ? {} : { updatedAt: load.updatedAt }),
        };
    });

    // config.yaml 里 sources 自身的配置错误（不挂在某个已生效来源上）→ 追加成状态 error 的伪来源；
    // 若同 id 已存在（如重复 / 字段非法但该来源仍生效）就把消息并进它的 issues。
    for (const err of configErrors) {
        const existing = statuses.find((status) => status.id === err.id);
        if (existing !== undefined) {
            const issues = [...existing.issues, { message: err.message }];
            const index = statuses.indexOf(existing);
            statuses[index] = { ...existing, state: 'error', issues };
            continue;
        }
        statuses.push({
            id: err.id,
            builtin: false,
            enabled: false,
            state: 'error',
            providerCount: 0,
            issues: [{ message: err.message }],
            providers: [],
        });
    }

    return { providers, sourceOf, sources: statuses };
}

function loadOneSource(home: string, meta: EffectiveSource, options: CatalogOptions | undefined): SourceLoad {
    if (!meta.enabled) return { meta, providers: [], infos: [], issues: [] };

    // 1. 定位文件（URL 来源读缓存；models.dev 另有 options.snapshotPath 与包内 bundled 两档兜底）
    let candidates: Array<{ path: string; origin: SourceOrigin }> = [];
    if (meta.url !== undefined) {
        if (meta.id === MODELS_DEV_SOURCE_ID) {
            const list: Array<{ path: string; origin: SourceOrigin }> = [];
            if (options?.snapshotPath !== undefined) list.push({ path: options.snapshotPath, origin: 'cache' });
            list.push({ path: sourceFilePath(home, meta.id), origin: 'cache' });
            if (meta.id === MODELS_DEV_SOURCE_ID) list.push({ path: bundledSnapshotPath(), origin: 'bundled' });
            candidates = list;
        } else {
            candidates = [{ path: sourceFilePath(home, meta.id), origin: 'cache' }];
        }
    } else if (meta.file !== undefined) {
        const path = isAbsolute(meta.file) ? meta.file : resolve(home, meta.file);
        candidates = [{ path, origin: 'file' }];
    }

    if (candidates.length === 0) {
        return {
            meta,
            providers: [],
            infos: [],
            issues: [{ message: `来源 "${meta.id}" 缺少 url 或 file（二选一）` }],
        };
    }

    const picked = candidates.find((candidate) => existsSync(candidate.path));
    if (picked === undefined) {
        // 内置 custom 文件不存在 = 还没有自定义 provider（正常，不是错）
        if (meta.id === CUSTOM_SOURCE_ID && meta.file !== undefined) {
            const path = isAbsolute(meta.file) ? meta.file : resolve(home, meta.file);
            return { meta, file: path, providers: [], infos: [], issues: [] };
        }
        if (meta.url !== undefined) {
            const message =
                meta.id === MODELS_DEV_SOURCE_ID
                    ? `来源 "models.dev" 没有缓存文件，也没有包内快照（尚未拉取：${sourceFilePath(home, meta.id)}）`
                    : `来源 "${meta.id}" 尚未拉取（缓存文件不存在：${sourceFilePath(home, meta.id)}）`;
            return { meta, file: sourceFilePath(home, meta.id), providers: [], infos: [], issues: [{ message }] };
        }
        return {
            meta,
            file: candidates[0]!.path,
            providers: [],
            infos: [],
            issues: [{ message: `来源 "${meta.id}" 的文件不存在：${candidates[0]!.path}` }],
        };
    }

    let updatedAt: number | undefined;
    try {
        updatedAt = statSync(picked.path).mtimeMs;
    } catch {
        /* mtime 拿不到不算错 */
    }

    const parsed = readJsonFile(picked.path);
    if (!parsed.ok) {
        return {
            meta,
            file: picked.path,
            origin: picked.origin,
            ...(updatedAt === undefined ? {} : { updatedAt }),
            providers: [],
            infos: [],
            issues: [{ message: `来源 "${meta.id}" 的 JSON 解析失败（${picked.path}）：${parsed.error}` }],
        };
    }
    if (!isRecord(parsed.value)) {
        return {
            meta,
            file: picked.path,
            origin: picked.origin,
            ...(updatedAt === undefined ? {} : { updatedAt }),
            providers: [],
            infos: [],
            issues: [{ message: `来源 "${meta.id}" 顶层必须是对象（provider id → provider 规格）：${picked.path}` }],
        };
    }

    const providers: LoadedProvider[] = [];
    const infos: SourceProviderInfo[] = [];
    const issues: SourceIssue[] = [];
    for (const [providerId, rawProvider] of Object.entries(parsed.value)) {
        const summary = summaryOf(providerId, rawProvider);
        const problems = validateProvider(rawProvider);
        if (problems.length > 0) {
            const message = `来源 "${meta.id}" 的 provider "${providerId}" 字段类型错：${problems.join('；')}`;
            issues.push({ providerId, message });
            infos.push({ ...summary, state: 'invalid', issue: message });
            continue;
        }
        providers.push({ providerId, spec: rawProvider as RawSpecProvider });
        infos.push({ ...summary, state: 'adopted' });
    }
    return {
        meta,
        file: picked.path,
        origin: picked.origin,
        ...(updatedAt === undefined ? {} : { updatedAt }),
        providers,
        infos,
        issues,
    };
}

/** 从原始 provider 对象里抽摘要（name / 模型数）；坏数据也能读（不校验） */
function summaryOf(providerId: string, raw: unknown): { providerId: string; name?: string; modelCount: number } {
    if (!isRecord(raw)) return { providerId, modelCount: 0 };
    const name = typeof raw['name'] === 'string' && raw['name'].trim() !== '' ? raw['name'] : undefined;
    const models = raw['models'];
    const modelCount = isRecord(models) ? Object.keys(models).length : 0;
    return { providerId, ...(name === undefined ? {} : { name }), modelCount };
}

// ── 校验（只看我们认识且会用到的字段类型；未知字段直接忽略 —— 来源是外部数据）──

/** 校验一个 provider 条目；返回问题列表（空 = 通过）。整体跳过该 provider，不吐半份坏规格 */
export function validateProvider(raw: unknown): string[] {
    const problems: string[] = [];
    if (!isRecord(raw)) return ['必须是对象'];
    for (const key of ['id', 'name', 'npm', 'api', 'doc']) {
        const value = raw[key];
        if (value !== undefined && value !== null && typeof value !== 'string') problems.push(`${key} 必须是字符串`);
    }
    const env = raw['env'];
    if (env !== undefined && env !== null) {
        if (!Array.isArray(env) || env.some((item) => typeof item !== 'string')) problems.push('env 必须是字符串数组');
    }
    const models = raw['models'];
    if (models !== undefined && models !== null) {
        if (!isRecord(models)) {
            problems.push('models 必须是对象（modelId → 模型规格）');
        } else {
            for (const [modelId, rawModel] of Object.entries(models)) {
                const modelProblems = validateModel(rawModel);
                if (modelProblems.length > 0) problems.push(`模型 "${modelId}"：${modelProblems.join('、')}`);
            }
        }
    }
    return problems;
}

function validateModel(raw: unknown): string[] {
    const problems: string[] = [];
    if (!isRecord(raw)) return ['必须是对象'];
    if (raw['name'] !== undefined && raw['name'] !== null && typeof raw['name'] !== 'string') {
        problems.push('name 必须是字符串');
    }
    const limit = raw['limit'];
    if (limit !== undefined && limit !== null) {
        if (!isRecord(limit)) problems.push('limit 必须是对象');
        else {
            for (const key of ['context', 'output'] as const) {
                const value = limit[key];
                if (value !== undefined && value !== null && typeof value !== 'number') {
                    problems.push(`limit.${key} 必须是数字`);
                }
            }
        }
    }
    const cost = raw['cost'];
    if (cost !== undefined && cost !== null) {
        if (!isRecord(cost)) problems.push('cost 必须是对象');
        else {
            for (const key of [
                'input',
                'output',
                'cache_read',
                'cache_write',
                'input_audio',
                'output_audio',
                'reasoning',
            ] as const) {
                const value = cost[key];
                if (value !== undefined && value !== null && typeof value !== 'number') {
                    problems.push(`cost.${key} 必须是数字`);
                }
            }
            const tiers = cost['tiers'];
            if (tiers !== undefined && tiers !== null && !Array.isArray(tiers)) problems.push('cost.tiers 必须是数组');
            const over = cost['context_over_200k'];
            if (over !== undefined && over !== null && !isRecord(over)) {
                problems.push('cost.context_over_200k 必须是对象');
            }
        }
    }
    for (const key of ['attachment', 'reasoning', 'tool_call', 'structured_output', 'temperature', 'open_weights'] as const) {
        const value = raw[key];
        if (value !== undefined && value !== null && typeof value !== 'boolean') problems.push(`${key} 必须是布尔`);
    }
    const reasoningOptions = raw['reasoning_options'];
    if (reasoningOptions !== undefined && reasoningOptions !== null) {
        if (!Array.isArray(reasoningOptions)) problems.push('reasoning_options 必须是数组');
        else {
            reasoningOptions.forEach((option, index) => {
                if (!isRecord(option)) {
                    problems.push(`reasoning_options[${String(index)}] 必须是对象`);
                    return;
                }
                if (option['type'] !== undefined && option['type'] !== null && typeof option['type'] !== 'string') {
                    problems.push(`reasoning_options[${String(index)}].type 必须是字符串`);
                }
                const values = option['values'];
                if (
                    values !== undefined &&
                    values !== null &&
                    (!Array.isArray(values) || values.some((item) => typeof item !== 'string'))
                ) {
                    problems.push(`reasoning_options[${String(index)}].values 必须是字符串数组`);
                }
            });
        }
    }
    const modalities = raw['modalities'];
    if (modalities !== undefined && modalities !== null) {
        if (!isRecord(modalities)) problems.push('modalities 必须是对象');
        else {
            for (const key of ['input', 'output'] as const) {
                const value = modalities[key];
                if (
                    value !== undefined &&
                    value !== null &&
                    (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
                ) {
                    problems.push(`modalities.${key} 必须是字符串数组`);
                }
            }
        }
    }
    for (const key of ['release_date', 'last_updated'] as const) {
        const value = raw[key];
        if (value !== undefined && value !== null && typeof value !== 'string') {
            problems.push(`${key} 必须是字符串`);
        }
    }
    return problems;
}

// ── JSON 读（按路径 + mtime + 大小缓存解析结果）────────────────────

type JsonRead = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string };

const jsonCache = new Map<string, { stamp: string; result: JsonRead }>();

function readJsonFile(path: string): JsonRead {
    let stamp: string;
    try {
        const stat = statSync(path);
        stamp = `${String(stat.mtimeMs)}:${String(stat.size)}`;
    } catch (cause) {
        return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
    const hit = jsonCache.get(path);
    if (hit !== undefined && hit.stamp === stamp) return hit.result;
    let result: JsonRead;
    try {
        result = { ok: true, value: JSON.parse(readFileSync(path, 'utf-8')) };
    } catch (cause) {
        result = { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
    jsonCache.set(path, { stamp, result });
    return result;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 读某个来源里一个 provider 的**原始 JSON 规格**（配置页 provider 树展开看细节用；按需读单个）。
 *
 * 找不到来源 / 文件 / provider → `undefined`（不抛业务异常；界面显示「读不到」）。
 * 只读单个 provider：models.dev 那种几 MB 的整份文件也不往 RPC 回包里塞。
 */
export function readSourceProvider(home: string, sourceId: string, providerId: string): unknown | undefined {
    const config = loadConfig(home);
    const { sources } = resolveSources(config.sources);
    const meta = sources.find((source) => source.id === sourceId);
    if (meta === undefined || !meta.enabled) return undefined;
    const candidates: string[] = [];
    if (meta.url !== undefined) {
        candidates.push(sourceFilePath(home, meta.id));
        if (meta.id === MODELS_DEV_SOURCE_ID) candidates.push(bundledSnapshotPath());
    } else if (meta.file !== undefined) {
        candidates.push(isAbsolute(meta.file) ? meta.file : resolve(home, meta.file));
    }
    const path = candidates.find((candidate) => existsSync(candidate));
    if (path === undefined) return undefined;
    const parsed = readJsonFile(path);
    if (!parsed.ok || !isRecord(parsed.value)) return undefined;
    return parsed.value[providerId];
}
