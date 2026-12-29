// @diy-agent/model-catalog — 把 `<数据根>/model/config.yaml` + `sources/*.json`（多来源，
// 统一 models.dev 格式）读成一份**可选的模型目录**。
//
//   import { loadCatalog, listAccounts, readAccountValue } from '@diy-agent/model-catalog';
//
//   const entries = loadCatalog('/Users/me/.diy');        // 无 key 值，accounts 只有名字
//   const names = listAccounts('/Users/me/.diy');          // [{ providerId, kind, names }]
//   const key = readAccountValue('/Users/me/.diy', 'deepseek'); // 单独一条路径；别打印
//
// ##467 写侧（配置页用；与读侧同一份文件口径）：
//   saveProvider(home, { providerId, spec, models, filter })  // spec → sources/custom.json，其余 → config.yaml
//   saveAccount(home, { providerId, name, value, kind })      // 返回 { chars }，**永不回 token 原值**
//   saveSource(home, { id, url, file, enabled }) / removeSource(home, id)  // config.yaml 的 sources 列表
//   removeAccount(home, providerId, name) / renameAccount(home, providerId, from, to)
//   removeProvider(home, providerId)
//   readDefaultModel(home) / saveDefaultModel(home, key) // config.yaml 顶层 defaultModel
//   readVisionModel(home) / saveVisionModel(home, key)   // config.yaml 顶层 visionModel（全局视觉模型）
//
// `home` = **模型配置目录**（`<数据根>/model`，model-runtime 的 modelHome）；
// 迁移：`migrateModelLayout(dataRoot)` 把旧布局（`<home>/model.yaml` 等）搬进 `<home>/model/`。
//
// 边界（##465）：
//   · 不含 key 值（目录 / 账号列表都只有名字）
//   · 不 import `@diy-agent/llm-provider`（数据与行为分离）
//   · 不读环境变量做选择，只在展开 `$VAR` 时用（可用 `options.env` 注入）

export { CatalogError } from './errors.js';
export type { CatalogErrorCode } from './errors.js';

// 算价与模型计价策略**不在本包**（2026-11-30 裁）：价目数据在这，但「怎么算钱」是模型族
// 自己的规则（如 DeepSeek 峰谷），已经和模型策略一起住到 `@diy-agent/llm-provider/cost`。
// 本包只给价目：`ModelCatalogCost`（USD / 1M tokens，来自 models.dev 快照 + model.yaml 覆盖）。

export {
    availableProviders,
    listAccountStates,
    listAccounts,
    listProviders,
    listSources,
    loadCatalog,
    lookupCatalogModel,
    readAccountValue,
    snapshotAvailable,
    snapshotPath,
} from "./catalog.js";
export { refreshSources, startSourcesRefresh } from "./refresh.js";
export { loadSpecLayer, readSourceProvider, resolveSources, validateProvider } from "./sources.js";
export type {
    SourceIssue,
    SourceOrigin,
    SourceProviderInfo,
    SourceState,
    SourceStatus,
    SpecLayer,
} from "./sources.js";
export { migrateModelLayout, legacyModelPaths } from "./migrate.js";
export type { MigrationMove, MigrationReport } from "./migrate.js";
export {
    configPath,
    CUSTOM_SOURCE_ID,
    customSourcePath,
    MODELS_DEV_SOURCE_ID,
    SOURCE_ID_PATTERN,
    sourceEtagFilePath,
    sourceFilePath,
    sourcesDir,
} from "./paths.js";
export {
    readDefaultModel,
    readVisionModel,
    removeAccount,
    removeProvider,
    renameAccount,
    saveAccount,
    saveDefaultModel,
    saveVisionModel,
    saveProvider,
    saveSource,
    removeSource,
} from "./write.js";
export type {
    AccountState,
    AvailableModel,
    AvailableProvider,
    CatalogModelLookup,
    ProviderAccountStates,
    ProviderSummary,
} from "./catalog.js";
export type {
    ProviderModelPatch,
    SaveAccountInput,
    SaveProviderInput,
    SaveSourceInput,
    SavedAccount,
} from "./write.js";
export { effectiveMaxOutputTokens } from "./catalog.js";
export { canSeeImages } from "./catalog.js";
export { ACCOUNT_ID_PREFIX, isAccountId, newAccountId } from "./account-id.js";
export { accountRefOf, ensureAccountIds, listAccountIdentities, resolveModelAccountId } from "./identities.js";
export type {
    CatalogOptions,
    ModelAccountIdentity,
    ModelCatalogCapabilities,
    ModelCatalogCost,
    ModelCatalogEntry,
    ProviderAccounts,
} from "./types.js";
