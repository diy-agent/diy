// @diy-agent/model-catalog — 把 `$DIY_HOME/model.yaml` + `providers.custom.yaml`（+ models.dev
// 快照）读成一份**可选的模型目录**。
//
//   import { loadCatalog, listAccounts, readAccountValue } from '@diy-agent/model-catalog';
//
//   const entries = loadCatalog('/Users/me/.diy');        // 无 key 值，accounts 只有名字
//   const names = listAccounts('/Users/me/.diy');          // [{ providerId, kind, names }]
//   const key = readAccountValue('/Users/me/.diy', 'deepseek'); // 单独一条路径；别打印
//
// ##467 写侧（配置页用；与读侧同一份文件口径）：
//   saveProvider(home, { providerId, spec, models, filter })  // spec → providers.custom.yaml，其余 → model.yaml
//   saveAccount(home, { providerId, name, value, kind })      // 返回 { chars }，**永不回 token 原值**
//   removeAccount(home, providerId, name) / renameAccount(home, providerId, from, to)
//   removeProvider(home, providerId)
//   readDefaultModel(home) / saveDefaultModel(home, key) // model.yaml 顶层 defaultModel
//   readVisionModel(home) / saveVisionModel(home, key)   // model.yaml 顶层 visionModel（全局视觉模型）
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
    loadCatalog,
    lookupCatalogModel,
    readAccountValue,
    snapshotAvailable,
    snapshotPath,
} from "./catalog.js";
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
} from "./write.js";
export type {
    AccountState,
    AvailableModel,
    AvailableProvider,
    CatalogModelLookup,
    ProviderAccountStates,
    ProviderSummary,
} from "./catalog.js";
export type { ProviderModelPatch, SaveAccountInput, SaveProviderInput, SavedAccount } from "./write.js";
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
