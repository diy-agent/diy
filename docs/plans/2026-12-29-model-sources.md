# 模型目录多来源 + 配置迁入 `model/` 目录（2026-12-29）

> 状态：定稿（Work #247 u1 + u2）

## 0. 结论先行

| 议题 | 结论 |
| --- | --- |
| 配置目录 | 从数据根根下散落的三个文件（`model.yaml` / `providers.custom.yaml` / `data/models.dev.json`）迁到 `<home>/model/`：`config.yaml` + `sources/*.json` |
| 规格格式 | 所有来源统一 **models.dev 格式**（provider → `{ id, env, npm, api, name, doc, models: { <modelId>: { … } } }`） |
| 来源 | 内置 `models.dev`（URL，带 6h 刷新 + 手动刷新；包内 bundled 兜底）+ 内置 `custom`（本地 `sources/custom.json`，写侧新增/编辑自定义 provider 直接写它）+ 用户导入来源（config 里每条 `{ id, url?, file?, enabled? }` 一个文件） |
| 同名 provider | **不允许同名**：默认 `models.dev` 最高优先（其它来源里与它同名的 provider **不采用**，按配置错误报出）；两个非 models.dev 来源同名同样不采用后到者 |
| 来源出错 | 单来源 / 单 provider 出错**不阻断**其它来源；错误带「来源 id + 故障 provider id + 原因」，经 `listSources` / `models.config.sources` 给 UI 看，不静默吞 |
| 旧配置迁移 | 启动时一次性自动迁移（`<home>/model/` 尚不存在 且 旧文件在）：原子建好新目录 → 旧文件改名 `.bak`；迁完只认新路径（无旧路径兼容读） |
| 写侧 | `saveProvider` / `saveAccount` / … 路径改到 `<home>/model/config.yaml` 与 `sources/custom.json`；`account_id` 原样保留 |
| 验收 | `./sha.sh check all` EXIT 0；新增来源 / 冲突 / 出错 / 迁移测试；lab 手工验证模型配置页 |

## 1. 现状（调研）

- `@diy-agent/model-catalog`（`catalog.ts`）把三份文件合起来读：
  - `<home>/model.yaml` —— 配置层（`stdProviders` / `customProviders` 两组：`accounts`、`filter`、`models` 覆盖；顶层 `defaultModel` / `visionModel`）；
  - `<home>/providers.custom.yaml` —— 自定义 provider 的规格（与 models.dev 同形，YAML）；
  - `<home>/data/models.dev.json` —— models.dev 快照（std provider 规格），包内 bundled 快照兜底。
- 写侧（`write.ts`）与账号身份（`identities.ts`）都直接读写这三个旧路径。
- `@diy-agent/models-dev-snapshot`：`SOURCE_URL`、`refreshSnapshot(home, url)`（ETag 在 `<home>/data/models.dev.etag`）、`startSnapshotRefresh`（6h）、`runtimeSnapshotAge`、`bundledSnapshotPath`。
- `@diy-agent/model-runtime`：`model-path.ts` 的 `modelConfigPath(env)` = `<DIY_HOME>/model.yaml`（或 `DIY_MODEL_CONFIG`），`modelHome(env)` = `dirname(modelConfigPath)`（= 目录根，喂给 catalog）。
- `apps/diy/server/app.ts`：`models.*` RPC（`list` / `config` / `refreshSnapshot` / 写侧）、`modelConfigView()`；UI 在 `apps/diy/src/workbench/ModelConfigView.tsx`。
- 痛点：只能有一份 models.dev 快照；自定义 provider 散在另一份 yaml；来源冲突 / 解析失败要么炸要么被静默吞掉。

## 2. 新布局

```text
<home>/                       # 数据根（DIY_HOME，生产 = ~/.diy）
  model/                      # ← 模型配置目录（model-runtime 的 modelHome；catalog 的 home 参数）
    config.yaml               # 配置层：accounts / filter / models 覆盖 / defaultModel / visionModel / sources
    sources/
      models.dev.json         # 内置来源 models.dev 的缓存（URL 刷新写入；缺了用包内 bundled 快照）
      models.dev.etag         # 上述 URL 来源的 ETag
      custom.json             # 内置来源 custom（本地）：自定义 provider 的规格（models.dev 格式）
      <sourceId>.json         # 每个 URL 导入来源的缓存（+ <sourceId>.etag）
      …                       # 本地 file 导入来源可在任意路径（config 里写 file）
```

- `<home>/model/config.yaml` 与旧 `model.yaml` **同一形状**（零改名迁移）＋ 新增顶层 `sources` 列表：

```yaml
# config.yaml
defaultModel: main@deepseek/deepseek-v4-pro
visionModel: main@opencode-go/deepseek-v4-flash-vision
stdProviders:
  deepseek:
    accounts:
      - type: apiKey
        name: main
        account_id: ma_0123456789abcdef01234567   # 稳定身份（B1），迁移/写回都保留
        data: { value: sk-… }
    filter:
      exclude: [legacy-1]
    models:
      deepseek-v4-pro: { name: DeepSeek V4 Pro, limit: { context: 1000000 } }
customProviders:
  diy-test:
    accounts:
      - type: apiKey
        name: diy-test
        account_id: ma_89abcdef0123456789abcdef
        data: { value: sk-… }
sources:
  # 可覆盖内置来源（models.dev / custom）或新增导入来源；不写 = 只用两个内置来源
  - { id: models.dev, enabled: true }                  # 内置默认来源（可改 url / 禁用）
  - { id: custom }                                      # 内置本地来源（sources/custom.json）
  - { id: my-gateway, url: https://example.com/models.dev.json }   # URL 导入来源 → 缓存 sources/my-gateway.json
  - { id: team-models, file: sources/team-models.json }            # 本地文件来源（相对 <home>/model/）
  - { id: old-export, file: /abs/path/models.json }
```

- `sources/<id>.json` / `sources/custom.json` —— **统一 models.dev 格式**（顶层：providerId → provider）：

```json
{
  "my-gateway": {
    "id": "my-gateway",
    "name": "My Gateway",
    "npm": "@ai-sdk/openai-compatible",
    "api": "https://gateway.example/v1",
    "env": ["MY_GATEWAY_KEY"],
    "doc": "https://example.com/docs",
    "models": {
      "deepseek-v4-pro": {
        "id": "deepseek-v4-pro",
        "name": "DeepSeek V4 Pro",
        "limit": { "context": 1000000, "output": 8192 },
        "cost": { "input": 0.28, "output": 0.42, "cache_read": 0.028 },
        "attachment": false,
        "reasoning": true,
        "reasoning_options": [{ "type": "effort", "values": ["low", "medium", "high"] }],
        "tool_call": true,
        "structured_output": true,
        "temperature": true,
        "modalities": { "input": ["text", "image"], "output": ["text"] }
      }
    }
  }
}
```

  原来 `providers.custom.yaml` 的内容（provider → `{ id, npm, api, name, doc, models }`）本身就是这个形状，迁移只需换文件名 + YAML→JSON。

### 来源列表语义

- `config.yaml` 的 `sources` 是**数组**，每条 `{ id, url?, file?, enabled? }`：
  - `id`：来源名（也是 URL 来源缓存文件名 `sources/<id>.json`），形状 `^[A-Za-z0-9][A-Za-z0-9._-]*$`；
  - `url`：URL 来源。内容由刷新写入 `sources/<id>.json` + `sources/<id>.etag`；
  - `file`：本地文件来源，直接读（相对路径相对 `<home>/model/`）；没有 `url` 也没有 `file` = 配置错误（来源状态 error）；
  - `enabled`：缺省 `true`；`false` = 不加载（状态 disabled）。
- **内置来源**（不写也在，可被 config 同 id 条目覆盖字段 / 禁用 / 改 url）：
  1. `models.dev`：`url = SOURCE_URL`（`https://models.dev/api.json`，`MODELS_DEV_URL` 可改）；缓存 `sources/models.dev.json`；**没有缓存时用包内 bundled 快照兜底**（origin = `bundled`）。
  2. `custom`：`file = sources/custom.json`（本地）；文件不存在 = 空集（正常，还没有自定义 provider）。
- 生效顺序：内置（`models.dev`、`custom`）在前，config 新增的来源按 config 顺序在后；config 同 id 条目覆盖内置条目的字段但**位置不变**（`models.dev` 永远第一 = 最高优先）。
- 写侧：`saveProvider` 的自定义 spec 写 `sources/custom.json`（不再写 `providers.custom.yaml`）；`models.saveSource` / `models.removeSource` 改 `config.yaml` 的 `sources`（删除导入来源同时清掉它的缓存 / etag 文件）。

## 3. 同名 provider 规则 + 错误形态

### 3.1 同名规则（2026-12-29 用户拍板）

- **不同来源之间不允许同名 provider**（provider id 重复）。
- **默认 `models.dev` 是最高优先级**：其它来源里出现 models.dev 已有的 provider id → 该 provider **不采用**，按配置错误报出（消息：`来源 "foo" 的 provider "opencode-go" 与默认 models.dev 同名，不采用`）。注意这里是**默认 models.dev 来源**（内置 `models.dev`），不是「任何来源都按顺序覆盖」。
- **两个非 models.dev 来源同名**同样不允许：先到者（`custom` 先于导入来源；导入来源按 config 顺序）采用，后到者的该 provider 不采用并报错（消息：`来源 "bar" 的 provider "x" 与来源 "foo" 同名，不采用`）。
- 规则在**加载时**（每次读目录）判定；`availableProviders` / `loadCatalog` / `listSources` 共用同一份结果。
- 同一来源内部没有「同名」问题（JSON 对象的键天然唯一）；provider 内模型按 `modelId` 合并（config 层 `models.<id>` 覆盖仍按原语义覆盖 spec 同 id 字段）。
- `models.dev` 被禁用（`enabled: false`）时，它不提供任何 provider，也就没有「与默认 models.dev 同名」的冲突。

### 3.2 错误形态（不静默吞、不阻断）

```ts
interface SourceIssue {
  providerId?: string;   // 能定位到 provider 就带（同名冲突 / provider 字段类型错）；整份 JSON 解析失败则无
  message: string;       // 人话：来源 id + 故障 provider id + 原因
}
interface SourceStatus {
  id: string;
  builtin: boolean;
  enabled: boolean;
  url?: string;
  file?: string;         // 实际读 / 缓存的文件（绝对路径）
  state: 'ok' | 'disabled' | 'error';
  origin?: 'cache' | 'bundled' | 'file';
  providerCount: number; // 采纳进目录的 provider 数（被冲突剔除的不算）
  issues: SourceIssue[];
  updatedAt?: number;    // 数据文件 mtime（epoch ms）
}
```

- **单来源 / 单 provider 出错不阻断其它来源**：
  - JSON 解析失败 / 顶层不是对象 → 该来源 `state: 'error'`，`issues` 一条（无 providerId），其它来源照常加载；
  - provider 字段类型错（`api` 非字符串、`models` 非对象、`limit.context` 非数字…）→ **该 provider 不采用**，记一条 `{ providerId, message: '来源 "s" 的 provider "p" 字段类型错：…' }`，同来源其它 provider 照常；
  - 同名冲突 → 该 provider 不采用，记一条带 providerId 的 issue（见 3.1）；
  - 本地 file 来源文件不存在（非内置 `custom`）→ `state: 'error'`，消息带路径；
  - URL 来源缓存文件不存在（内置 `models.dev` 且 bundled 也不在时 / 导入来源未刷新）→ `state: 'error'`，消息说清「尚未拉取」。
- 来源状态通过 `listSources(modelHome)`（catalog）与 `models.config` 回包的 `sources` 字段（协议 `ModelConfigSourceView[]`）给到调用方；模型配置页展示每个来源的状态 + 故障列表（红色，不静默吞）。`models.refreshSnapshot` 回包还带本次各 URL 来源的刷新结果 `refresh.sources[]`。

## 4. URL 来源刷新

- 每个 URL 来源独立缓存：`sources/<id>.json` + `sources/<id>.etag`（`If-None-Match` 条件请求，304 = 不写）。
- 自动：启动时刷新一次 + 之后每 6 小时（`DEFAULT_INTERVAL_MS`）刷新所有 enabled 的 URL 来源（内置 `models.dev` + config 里的 url 来源）。失败**只 warn 不炸**（记来源状态 error + 日志一行）。
- 手动：`models.refreshSnapshot` RPC（模型配置页「更新模型数据」按钮）→ 刷新所有 URL 来源，回整页配置（含 `sources` 状态）+ `refresh` 汇总（`state` / `providers` / `error` 兼容旧字段；`sources[]` 逐来源结果）。
- `models.saveSource` 写入 URL 来源后**立即尝试拉一次**（失败记进来源状态，不抛）；本地 `file` 来源不需要刷新。
- `@diy-agent/models-dev-snapshot` 提供通用的 `refreshSource(modelHome, sourceId, url)`（写 `sources/<id>.json` + `.etag`）；`refreshSnapshot` / `startSnapshotRefresh` / `runtimeSnapshotPath` / `runtimeSnapshotAge` 保留，等价于 `sourceId = 'models.dev'`。

## 5. 旧配置一次性自动迁移

触发条件（两者同时）：

1. 旧文件至少有一个存在：`<home>/model.yaml`、`<home>/providers.custom.yaml`、`<home>/data/models.dev.json`（`data/models.dev.etag` 跟着搬）；
2. `<home>/model/` **尚不存在**。

动作（幂等、原子）：

1. 在 `<home>` 下建临时目录，写好：
   - `config.yaml` ← `model.yaml` 原文（保留全部字段：accounts / `account_id` / filter / models 覆盖 / defaultModel / visionModel）；
   - `sources/custom.json` ← `providers.custom.yaml` 解析成 JSON（models.dev 格式）；
   - `sources/models.dev.json` ← `data/models.dev.json` 原文；`sources/models.dev.etag` ← `data/models.dev.etag`（有就搬）。
2. 临时目录 **rename 成 `<home>/model`**（同盘原子）；rename 失败（别人已经建了）就当已迁移，清理临时目录退出。
3. 旧文件逐个改名 `*.bak`（`<home>/model.yaml.bak`、`<home>/providers.custom.yaml.bak`、`<home>/data/models.dev.json.bak`、`<home>/data/models.dev.etag.bak`）；已有同名 `.bak` 先删再改名。
4. 返回报告 `{ migrated, moved: [{from,to}], backups: [...], issues: [...] }`；启动期（`resolveConfig`）把它写进 `config.notes` 日志（逐条说清搬了什么），`migrated: false` 时不吭声。

- **迁完只认新路径**：catalog / 写侧 / snapshot 刷新只读 `<home>/model/...`，不再兼容旧路径。
- 第二次启动：`<home>/model/` 已存在 → 什么都不做（幂等）。
- 旧文件一个都没有（全新数据根）→ 什么都不做（不建 `model/`；`configured: false` 横幅照旧）。
- 迁移在 `resolveConfig`（diy-runtime，async）里调用 `migrateModelLayout(home)`（catalog 导出；参数是**数据根**）。

## 6. 读 / 写侧与 RPC / UI 变化

### 读侧（`@diy-agent/model-catalog`）

- 目录参数语义：`home` = **模型配置目录**（`<数据根>/model`）；`config.yaml` + `sources/` 都在它下面。
- 新增导出：`migrateModelLayout(dataRoot)`、`listSources(modelHome, options?)`、`refreshSources(modelHome)`、`startSourcesRefresh(modelHome, intervalMs, log?)`、`sourceCachePath` / `customSourcePath` / `configPath`。
- `availableProviders` 的 `AvailableProvider` 加 `source?: string`（spec 来自哪个来源）。
- `snapshotPath(modelHome)` = `<modelHome>/sources/models.dev.json`，`snapshotAvailable` 语义不变（缓存或 bundled 在）。
- `@diy-agent/model-runtime`：`modelConfigPath(env)` = `<DIY_HOME>/model/config.yaml`（或 `DIY_MODEL_CONFIG`）；`modelHome(env)` = `dirname(modelConfigPath)` = `<DIY_HOME>/model`。
- `@diy-agent/diy-runtime`：`DiyConfig` 加 `modelDir`（= `dirname(modelConfigPath)`）；`modelConfigHint` 判 `config.modelConfigPath` 在不在；`resolveConfig` 调迁移并把报告写进 `notes`。

### 写侧（`write.ts` / `identities.ts`）

- 配置文档：`<modelHome>/config.yaml`（读写复用 `readDoc` / `writeDoc`，原子写）。
- 自定义 provider spec：`<modelHome>/sources/custom.json`（JSON 读写，同样原子写）。
- `account_id`：`saveAccount` / `renameAccount` / `removeAccount` / `identities` 都照旧保留；迁移原样搬 `model.yaml`。

### RPC / 协议

- `ModelConfigSnapshot` 加 `sources: ModelConfigSourceView[]`（`id / builtin / enabled / url? / file? / state / origin? / providerCount / issues[{providerId?, message}] / updatedAt?`）；`ModelConfigProvider` 加 `source?: string`。
- 新增 `models.saveSource`（`{ id, url?, file?, enabled? }` → 整页配置；URL 来源顺手拉一次）与 `models.removeSource`（`{ id }` → 整页配置）。
- `models.refreshSnapshot`：刷新**全部** URL 来源；回包 `refresh` 兼容旧字段（`state` / `providers` / `error`，取聚合）并带 `sources[]` 逐来源结果。

### UI（`ModelConfigView.tsx`）

- 侧栏底部加「数据源」区：列出来源（id / 类型 / 状态 / provider 数），error 来源红字列出故障 provider 与消息；「更新模型数据」刷新所有 URL 来源；
- 一个「添加来源」小表单（id + URL 或本地文件路径），导入来源可删；内置来源可禁用（写 `enabled: false`）。

### 脚本 / 种子

- `scripts/seed-run-home.sh`：优先拷 `<SRC>/model/` 整目录；源仍是旧布局时退回拷旧文件（目标实例启动时自动迁移）。
- `scripts/seed-test-llm.mjs`：写 `<home>/model/config.yaml`（`customProviders.<id>.accounts`）与 `<home>/model/sources/custom.json`。
- 知识库 `where/where.md` 的 `config` 节改指 `<home>/model/config.yaml`。

## 7. 测试计划

- `pkgs.ts/model/catalog/tests/`：既有测试夹具改新布局；新增 `sources.test.ts`（多来源合并 / 与 models.dev 同名不采用且报错 / 两非 models.dev 来源同名 / 来源 JSON 坏掉不阻断 / provider 字段类型错带 provider id / 禁用来源 / bundled 兜底 / URL 缓存文件 / 本地 file 来源 / 缺文件报错）与 `migrate.test.ts`（旧三文件迁移、`.bak`、幂等、`account_id` 保留、旧目录存在则跳过）。
- `pkgs.ts/model/models-dev-snapshot/tests/refresh.test.ts`：`refreshSource` 写独立缓存 + etag / 304 不写 / 非 2xx 失败不抛。
- `pkgs.ts/app/diy-runtime/tests/config.test.ts`：`modelConfigPath` / `modelDir` 新路径；`resolveConfig` 触发迁移并写 note。
- `apps/diy/tests/models.test.ts` 等：夹具改新布局；加 `models.saveSource` / `removeSource` / `refreshSnapshot` 的 `sources` 状态回包测试。
- `./sha.sh check all` EXIT 0。
