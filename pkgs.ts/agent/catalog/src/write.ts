// write.ts — 配置的**写侧**：provider / 账号 / 默认模型落回 `<modelHome>/config.yaml`
// （+ 自定义 provider 规格进 `<modelHome>/sources/custom.json`；来源列表进 config.yaml 的 `sources`）。
//
// 与 catalog.ts 的分工：那边只读投影，这边只改文件；两边共用同一份原始形状口径
// （配置是人在编辑的 YAML / JSON，缺字段给缺省，结构非法 fail-fast）。
//
// 布局（2026-12-29 起）：`home` = **模型配置目录**（`<数据根>/model`），见 docs/plans/2026-12-29-model-sources.md。
//
// 硬边界（##467）：
//   · **key 只进不出**：`saveAccount` 只接受 value、只返回 `{ chars }`，绝不回读原值；
//     本文件里没有任何把 key 写进返回值 / 错误消息的路径。
//   · 所有写入走 `writeFileAtomic`（同目录 tmp → rename），失败不留半截文件、目标逐字不变。
//   · 只改目标字段，**不重排 / 不丢**用户已有的其它字段（整份 dump 但原对象先读后改）。
//   · 不含 DOM、不含 Electron —— 主进程与单测共用。

import { existsSync, readFileSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import { isAccountId, newAccountId } from './account-id.js';
import { writeFileAtomic } from './atomic.js';
import { CatalogError, isEmptyDocument } from './errors.js';
import {
    configPath,
    CUSTOM_SOURCE_ID,
    customSourcePath,
    MODELS_DEV_SOURCE_ID,
    SOURCE_ID_PATTERN,
    sourceEtagFilePath,
    sourceFilePath,
} from './paths.js';
import type { ModelCatalogCost } from './types.js';

type Rec = Record<string, unknown>;

/** 一个模型的覆盖字段（写到 model.yaml 的 `<group>.<providerId>.models.<modelId>`） */
export interface ProviderModelPatch {
    readonly name?: string;
    /** 上下文窗口（tokens）→ `limit.context` */
    readonly contextWindow?: number;
    /** 价目 → `cost.{input,output,cache_read,cache_write}` */
    readonly cost?: ModelCatalogCost;
}

/** `saveProvider` 的入参：spec 进 sources/custom.json（custom 来源），models 覆盖进 config.yaml */
export interface SaveProviderInput {
    readonly providerId: string;
    /** 缺省：已在 model.yaml 里就沿用原分组，否则 custom */
    readonly kind?: 'std' | 'custom';
    /** 自定义 provider 的 spec（只对 custom 有效） */
    readonly spec?: {
        readonly id?: string;
        readonly npm?: string;
        readonly api?: string;
    };
    /** 模型覆盖（合并；不传 = 不动已有覆盖） */
    readonly models?: Readonly<Record<string, ProviderModelPatch>>;
    /** 要删掉的模型覆盖（只删 model.yaml 的覆盖；spec 里有的模型仍在目录里） */
    readonly removeModels?: readonly string[];
    /**
     * 模型开关（`filter.include` / `filter.exclude`）：`undefined` = 不动，`null` = 删掉这个键。
     *
     * 两者语义不同、不能互相替代：`include` 非空时**只**认列出的那几个（白名单），
     * 空 / 不写 = 全要；`exclude` 是黑名单（同时写时 exclude 优先）。
     */
    readonly filter?: {
        readonly include?: readonly string[] | null;
        readonly exclude?: readonly string[] | null;
    };
}

/** `saveAccount` 的入参：value 是唯一会流进来的 key */
export interface SaveAccountInput {
    readonly providerId: string;
    readonly name: string;
    readonly value: string;
    /**
     * 不在 `model.yaml` 里时先建这一段（界面的「连接」：目录里有、配置里还没有）。
     * 不传 = 保持原行为（未知 provider 直接报错）——调用方必须显式说明它在新建。
     */
    readonly kind?: 'std' | 'custom';
}

/** `saveAccount` 的返回值 —— **只有长度**，没有 value */
export interface SavedAccount {
    readonly providerId: string;
    readonly name: string;
    readonly chars: number;
}

// ── 公开 API ─────────────────────────────────────

/** 新增 / 更新一个 provider：spec 写 sources/custom.json，模型覆盖写 config.yaml */
export function saveProvider(home: string, input: SaveProviderInput): void {
    const providerId = requireProviderId(input.providerId);
    const modelPath = configPath(home);
    const modelDoc = readDoc(modelPath);
    const kind = input.kind ?? existingKind(modelDoc, providerId) ?? 'custom';

    if (input.spec !== undefined) {
        if (kind !== 'custom') {
            throw new CatalogError(
                'catalog/invalid-options',
                `provider "${providerId}" 是 std 分组：spec（api/npm）只对 custom provider 有效`,
                providerId,
            );
        }
        const customPath = customSourcePath(home);
        const customDoc = readJsonDoc(customPath);
        const spec = asRecord(customDoc[providerId]) ?? {};
        spec['id'] = input.spec.id ?? providerId;
        if (input.spec.npm !== undefined) spec['npm'] = input.spec.npm;
        if (input.spec.api !== undefined) spec['api'] = input.spec.api;
        customDoc[providerId] = spec;
        writeJsonDoc(customPath, customDoc);
    }

    const group = ensureGroup(modelDoc, kind);
    const provider = asRecord(group[providerId]) ?? {};
    if (input.models !== undefined && Object.keys(input.models).length > 0) {
        const models = asRecord(provider['models']) ?? {};
        for (const [modelId, patch] of Object.entries(input.models)) {
            if (modelId.trim() === '') {
                throw new CatalogError('catalog/invalid-options', '模型 id 不能为空', providerId);
            }
            models[modelId] = mergeModelPatch(asRecord(models[modelId]) ?? {}, patch);
        }
        provider['models'] = models;
    }
    if (input.removeModels !== undefined && input.removeModels.length > 0) {
        const models = asRecord(provider['models']);
        if (models !== null) {
            for (const modelId of input.removeModels) delete models[modelId];
            provider['models'] = models;
        }
    }
    if (input.filter !== undefined) {
        const filter = asRecord(provider['filter']) ?? {};
        applyFilter(filter, 'include', input.filter.include, providerId);
        applyFilter(filter, 'exclude', input.filter.exclude, providerId);
        // 两个键都删干净就不留一个空 `filter: {}`（那是噪音，不是配置）
        if (Object.keys(filter).length === 0) delete provider['filter'];
        else provider['filter'] = filter;
    }
    group[providerId] = provider;
    writeDoc(modelPath, modelDoc);
}

/** 从 config.yaml 与 sources/custom.json 里一起删掉一个 provider */
export function removeProvider(home: string, providerId: string): void {
    const id = requireProviderId(providerId);
    const modelPath = configPath(home);
    const modelDoc = readDoc(modelPath);
    let touched = false;
    for (const groupKey of ['stdProviders', 'customProviders'] as const) {
        const group = asRecord(modelDoc[groupKey]);
        if (group !== null && id in group) {
            delete group[id];
            touched = true;
        }
    }
    if (touched) writeDoc(modelPath, modelDoc);

    const customPath = customSourcePath(home);
    let customTouched = false;
    const customDoc = readJsonDoc(customPath);
    if (id in customDoc) {
        delete customDoc[id];
        writeJsonDoc(customPath, customDoc);
        customTouched = true;
    }

    if (!touched && !customTouched) {
        throw new CatalogError('catalog/unknown-provider', `没有 provider "${id}"`, id);
    }
}

/**
 * 设置 / 更换一个账号的 key。
 *
 * 返回值**只有长度**：`{ providerId, name, chars }`。原值不落日志、不进返回值，
 * 调用方（UI / IPC）拿不到明文，就没有回显的可能。
 */
export function saveAccount(home: string, input: SaveAccountInput): SavedAccount {
    const providerId = requireProviderId(input.providerId);
    const name = input.name.trim();
    if (name === '') {
        throw new CatalogError('catalog/invalid-options', '账号名不能为空', providerId);
    }
    if (typeof input.value !== 'string' || input.value.trim() === '') {
        throw new CatalogError('catalog/invalid-options', `provider "${providerId}" 的 key 不能为空`, providerId);
    }

    const path = configPath(home);
    const doc = readDoc(path);
    const declared = existingKind(doc, providerId);
    if (declared === null && input.kind === undefined) {
        throw new CatalogError('catalog/unknown-provider', `model.yaml 里没有 provider "${providerId}"`, providerId);
    }
    const kind = declared ?? input.kind!;
    const group = ensureGroup(doc, kind);
    const provider = asRecord(group[providerId]) ?? {};
    const accounts = Array.isArray(provider['accounts']) ? (provider['accounts'] as unknown[]) : [];
    const next = accounts.map((item) => asRecord(item) ?? {});
    const index = next.findIndex((account, i) => accountNameOf(account, i) === name);
    if (index >= 0) {
        const account = next[index]!;
        account['type'] = typeof account['type'] === 'string' ? account['type'] : 'apiKey';
        // 稳定身份（B1）：换 key / 改 type 不动 account_id；老条目缺 id 时补一个
        if (!isAccountId(account['account_id'])) account['account_id'] = newAccountId();
        const data = asRecord(account['data']) ?? {};
        data['value'] = input.value;
        account['data'] = data;
        next[index] = account;
    } else {
        // 新账号 = 新身份；删掉后再加同名账号也走这里（不复用退役 id）
        next.push({ type: 'apiKey', name, account_id: newAccountId(), data: { value: input.value } });
    }
    provider['accounts'] = next;
    group[providerId] = provider;
    writeDoc(path, doc);

    return { providerId, name, chars: input.value.length };
}

/** 删掉一个账号（连同它的 key）。未命中就报错 —— 「删了但还留着」最难排 */
export function removeAccount(home: string, providerId: string, name: string): void {
    const id = requireProviderId(providerId);
    const path = configPath(home);
    const doc = readDoc(path);
    const kind = existingKind(doc, id);
    if (kind === null) {
        throw new CatalogError('catalog/unknown-provider', `model.yaml 里没有 provider "${id}"`, id);
    }
    const group = ensureGroup(doc, kind);
    const provider = asRecord(group[id]) ?? {};
    const accounts = Array.isArray(provider['accounts']) ? (provider['accounts'] as unknown[]) : [];
    const kept = accounts
        .map((item) => asRecord(item) ?? {})
        .filter((account, index) => accountNameOf(account, index) !== name);
    if (kept.length === accounts.length) {
        throw new CatalogError('catalog/unknown-account', `provider "${id}" 没有账号 "${name}"`, id);
    }
    if (kept.length === 0) {
        // 删掉最后一个账号 = 这家再没有任何可发的东西：整段摘掉，别留 `accounts: []`
        // （留着的后果是它继续挂在「已接入」里，而它一个能用的 key 都没有，发出去必失败）
        delete provider['accounts'];
        if (Object.keys(provider).length === 0) delete group[id];
        else group[id] = provider;
    } else {
        provider['accounts'] = kept;
        group[id] = provider;
    }
    writeDoc(path, doc);
}

/** 账号改名（key 一并不动、也不经过返回值：整个改名都在文件里完成） */
export function renameAccount(home: string, providerId: string, from: string, to: string): void {
    const id = requireProviderId(providerId);
    const next = to.trim();
    if (next === '') throw new CatalogError('catalog/invalid-options', '新账号名不能为空', id);
    const path = configPath(home);
    const doc = readDoc(path);
    const kind = existingKind(doc, id);
    if (kind === null) {
        throw new CatalogError('catalog/unknown-provider', `model.yaml 里没有 provider "${id}"`, id);
    }
    const group = ensureGroup(doc, kind);
    const provider = asRecord(group[id]) ?? {};
    const accounts = Array.isArray(provider['accounts']) ? (provider['accounts'] as unknown[]) : [];
    const rows = accounts.map((item) => asRecord(item) ?? {});
    const index = rows.findIndex((account, i) => accountNameOf(account, i) === from);
    if (index < 0) {
        throw new CatalogError('catalog/unknown-account', `provider "${id}" 没有账号 "${from}"`, id);
    }
    if (rows.some((account, i) => i !== index && accountNameOf(account, i) === next)) {
        throw new CatalogError('catalog/invalid-options', `provider "${id}" 已有账号 "${next}"`, id);
    }
    const account = rows[index]!;
    // 改名只动 name：account_id 原样保留（去掉这一步就等于换了身份）
    if (!isAccountId(account['account_id'])) account['account_id'] = newAccountId();
    account['name'] = next;
    rows[index] = account;
    provider['accounts'] = rows;
    group[id] = provider;
    writeDoc(path, doc);
}

/** 读 `model.yaml` 顶层的默认模型（`provider/model`）；没设 = null */
export function readDefaultModel(home: string): string | null {
    const value = readDoc(configPath(home))['defaultModel'];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** 写 / 清空默认模型（null 或空串 = 删除该字段） */
export function saveDefaultModel(home: string, modelKey: string | null): void {
    const path = configPath(home);
    const doc = readDoc(path);
    if (modelKey === null || modelKey.trim() === '') {
        delete doc['defaultModel'];
    } else {
        const key = modelKey.trim();
        if (!key.includes('/')) {
            throw new CatalogError('catalog/invalid-options', `默认模型必须写成 provider/model：${key}`, key);
        }
        doc['defaultModel'] = key;
    }
    writeDoc(path, doc);
}

/** 读 `model.yaml` 顶层的视觉模型（`account@provider/model`）；没设 = null */
export function readVisionModel(home: string): string | null {
    const value = readDoc(configPath(home))['visionModel'];
    return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/** 写 / 清空视觉模型（null 或空串 = 删除该字段） */
export function saveVisionModel(home: string, modelKey: string | null): void {
    const path = configPath(home);
    const doc = readDoc(path);
    if (modelKey === null || modelKey.trim() === '') {
        delete doc['visionModel'];
    } else {
        const key = modelKey.trim();
        if (!key.includes('/')) {
            throw new CatalogError('catalog/invalid-options', `视觉模型必须写成 account@provider/model：${key}`, key);
        }
        doc['visionModel'] = key;
    }
    writeDoc(path, doc);
}

/** `saveSource` 的入参：config.yaml 的 `sources` 一条（可覆盖内置来源，或新增导入来源） */
export interface SaveSourceInput {
    readonly id: string;
    /** URL 来源：刷新时 fetch，缓存 `sources/<id>.json` + `.etag` */
    readonly url?: string;
    /** 本地 file 来源（相对 `<modelHome>` 或绝对路径） */
    readonly file?: string;
    readonly enabled?: boolean;
}

/**
 * 新增 / 更新一个来源（写 config.yaml 的 `sources` 数组）。
 *
 * - 已在列表里：更新给定字段（给 url 就清 file，反之亦然）；
 * - 不在列表里：内置来源（models.dev / custom）可只给 `enabled` 覆盖；新增来源必须给 url 或 file 之一。
 */
export function saveSource(home: string, input: SaveSourceInput): void {
    const id = requireSourceId(input.id);
    if (input.url !== undefined && (typeof input.url !== 'string' || input.url.trim() === '')) {
        throw new CatalogError('catalog/invalid-options', `来源 "${id}" 的 url 不能为空`, id);
    }
    if (input.file !== undefined && (typeof input.file !== 'string' || input.file.trim() === '')) {
        throw new CatalogError('catalog/invalid-options', `来源 "${id}" 的 file 不能为空`, id);
    }
    if (input.url !== undefined && input.file !== undefined) {
        throw new CatalogError('catalog/invalid-options', `来源 "${id}" 只能给 url 或 file 之一`, id);
    }
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
        throw new CatalogError('catalog/invalid-options', `来源 "${id}" 的 enabled 必须是布尔`, id);
    }
    const builtin = id === MODELS_DEV_SOURCE_ID || id === CUSTOM_SOURCE_ID;
    const path = configPath(home);
    const doc = readDoc(path);
    const list = Array.isArray(doc['sources']) ? (doc['sources'] as unknown[]) : [];
    const rows = list.map((item) => asRecord(item) ?? {});
    const index = rows.findIndex((row) => row['id'] === id);
    if (index >= 0) {
        const row = rows[index]!;
        if (input.url !== undefined) {
            row['url'] = input.url.trim();
            delete row['file'];
        }
        if (input.file !== undefined) {
            row['file'] = input.file.trim();
            delete row['url'];
        }
        if (input.enabled !== undefined) row['enabled'] = input.enabled;
        rows[index] = row;
    } else {
        if (input.url === undefined && input.file === undefined && !builtin) {
            throw new CatalogError('catalog/invalid-options', `新增来源 "${id}" 必须给 url 或 file 之一`, id);
        }
        rows.push({
            id,
            ...(input.url === undefined ? {} : { url: input.url.trim() }),
            ...(input.file === undefined ? {} : { file: input.file.trim() }),
            ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
        });
    }
    doc['sources'] = rows;
    writeDoc(path, doc);
}

/**
 * 删掉一个来源：从 config.yaml 的 `sources` 去掉该条（导入来源同时删它的缓存 / etag 文件）。
 * 内置来源没有覆盖条时不能「删」（只能 `enabled: false` 禁用）。
 */
export function removeSource(home: string, sourceId: string): void {
    const id = requireSourceId(sourceId);
    const builtin = id === MODELS_DEV_SOURCE_ID || id === CUSTOM_SOURCE_ID;
    const path = configPath(home);
    const doc = readDoc(path);
    const list = Array.isArray(doc['sources']) ? (doc['sources'] as unknown[]) : [];
    const rows = list.map((item) => asRecord(item) ?? {});
    const kept = rows.filter((row) => row['id'] !== id);
    if (kept.length === rows.length) {
        if (builtin) {
            throw new CatalogError(
                'catalog/invalid-options',
                `来源 "${id}" 是内置来源：不能删，只能在 sources 里设 enabled: false 禁用`,
                id,
            );
        }
        throw new CatalogError('catalog/unknown-source', `没有来源 "${id}"`, id);
    }
    if (kept.length === 0) delete doc['sources'];
    else doc['sources'] = kept;
    writeDoc(path, doc);
    if (!builtin) {
        // 导入来源的缓存跟着清掉（否则同名重建会读到旧内容）；没有文件不算错
        for (const file of [sourceFilePath(home, id), sourceEtagFilePath(home, id)]) {
            try {
                rmSync(file, { force: true });
            } catch {
                /* 删缓存失败不盖住「配置已改」这个事实 */
            }
        }
    }
}

// ── 内部 ─────────────────────────────────────────

function requireSourceId(sourceId: string): string {
    const id = typeof sourceId === 'string' ? sourceId.trim() : '';
    if (id === '') throw new CatalogError('catalog/invalid-options', '来源 id 不能为空');
    if (!SOURCE_ID_PATTERN.test(id)) {
        throw new CatalogError(
            'catalog/invalid-options',
            `来源 id 不合法：${id}（要字母数字开头，只含字母数字 + . _ -）`,
            id,
        );
    }
    return id;
}

function requireProviderId(providerId: string): string {
    const id = typeof providerId === 'string' ? providerId.trim() : '';
    if (id === '') throw new CatalogError('catalog/invalid-options', 'provider id 不能为空');
    if (/\s/.test(id)) throw new CatalogError('catalog/invalid-options', `provider id 不能含空白：${id}`, id);
    return id;
}

function existingKind(doc: Rec, providerId: string): 'std' | 'custom' | null {
    if (providerId in (asRecord(doc['stdProviders']) ?? {})) return 'std';
    if (providerId in (asRecord(doc['customProviders']) ?? {})) return 'custom';
    return null;
}

function ensureGroup(doc: Rec, kind: 'std' | 'custom'): Rec {
    const key = kind === 'std' ? 'stdProviders' : 'customProviders';
    const group = asRecord(doc[key]) ?? {};
    doc[key] = group;
    return group;
}

function mergeModelPatch(target: Rec, patch: ProviderModelPatch): Rec {
    const out: Rec = { ...target };
    if (patch.name !== undefined) out['name'] = patch.name;
    if (patch.contextWindow !== undefined) {
        const limit = asRecord(out['limit']) ?? {};
        limit['context'] = patch.contextWindow;
        out['limit'] = limit;
    }
    if (patch.cost !== undefined) {
        const cost = asRecord(out['cost']) ?? {};
        // 价目是整块覆盖：snake_case 三个字段按给定值写，其余（tiers 等）保留
        out['cost'] = {
            ...cost,
            input: patch.cost.input,
            output: patch.cost.output,
            ...(patch.cost.cacheRead === undefined ? {} : { cache_read: patch.cost.cacheRead }),
            ...(patch.cost.cacheWrite === undefined ? {} : { cache_write: patch.cost.cacheWrite }),
        };
    }
    return out;
}

/** 写一个 filter 键：`undefined` 不动、`null` 删、数组写。**只认字符串数组**（写脏了比报错难排） */
function applyFilter(
    filter: Rec,
    key: 'include' | 'exclude',
    value: readonly string[] | null | undefined,
    providerId: string,
): void {
    if (value === undefined) return;
    if (value === null) {
        delete filter[key];
        return;
    }
    const ids = value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter((item) => item !== '');
    if (ids.length !== value.length) {
        throw new CatalogError('catalog/invalid-options', `filter.${key} 里有空项（provider "${providerId}"）`, providerId);
    }
    if (ids.length === 0) {
        delete filter[key];
        return;
    }
    filter[key] = [...new Set(ids)];
}

function accountNameOf(account: Rec, index: number): string {
    return typeof account['name'] === 'string' ? account['name'] : String(index);
}

export function readDoc(path: string): Rec {
    if (!existsSync(path)) return {};
    let raw: unknown;
    try {
        raw = loadYaml(readFileSync(path, 'utf-8'));
    } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        // 空文档（0 字节 / 只有注释）当 `{}`：配置页要能往一个刚建出来的空文件里写东西，
        // 而 js-yaml 把它当错误抛。读写两侧同一口径（见 catalog.ts 的同名判断）。
        if (isEmptyDocument(message)) return {};
        throw new CatalogError('catalog/invalid-config', `${path} 解析失败：${message}`, path);
    }
    if (raw === null || raw === undefined) return {};
    if (!isRecord(raw)) throw new CatalogError('catalog/invalid-config', `${path} 顶层必须是映射`, path);
    return raw;
}

export function writeDoc(path: string, doc: Rec): void {
    writeFileAtomic(path, dumpYaml(doc, { indent: 2, noRefs: true, lineWidth: 200 }));
}

/** 读一份 JSON 对象文档（`sources/custom.json`；不存在 / 空文件 = `{}`） */
export function readJsonDoc(path: string): Rec {
    if (!existsSync(path)) return {};
    const text = readFileSync(path, 'utf-8');
    if (text.trim() === '') return {};
    let raw: unknown;
    try {
        raw = JSON.parse(text);
    } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        throw new CatalogError('catalog/invalid-config', `${path} 解析失败：${message}`, path);
    }
    if (!isRecord(raw)) throw new CatalogError('catalog/invalid-config', `${path} 顶层必须是对象`, path);
    return raw;
}

/** 写一份 JSON 对象文档（原子写） */
export function writeJsonDoc(path: string, doc: Rec): void {
    writeFileAtomic(path, `${JSON.stringify(doc, null, 2)}\n`);
}

function asRecord(value: unknown): Rec | null {
    return isRecord(value) ? value : null;
}

function isRecord(value: unknown): value is Rec {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
