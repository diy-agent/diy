# 模型账号稳定身份 B1（2026-12-29）

> 状态：定稿（Work #256 u2）· 迁移 155（`model-account-id`）

## 0. 结论先行

| 议题 | 结论 |
| --- | --- |
| 身份模型 | 直接上 **B1**：`model.yaml` 的账号条目加 `account_id`（独立随机 `ma_<24 hex>`）；**不做 B2**（不内嵌 model_key、不用 apiKey hash） |
| 稳定性 | 改名 / 换 key / 同 provider 多账号：id 不变；删账号 = 退役（历史行保留旧 id，同名重加生成新 id、不复用） |
| 落库 | `agent_bots` / `agent_turn_requests` / `agent_turns` 各加 `account_id TEXT`；旧 `model_key` 继续写，**只作历史展示快照，不回写** |
| 迁移 155 | 加三列 + 按完整旧 `model_key`（`account@provider/model`）取 `(provider, account)` 映射 `model.yaml` 账号的 `account_id` 回填；缺口保持 NULL 并计数 |
| 双写 | 三条写路径（`setBotModel` / `saveSettlement` / 每请求 `usage()` 行）同时写 `model_key` 与 `account_id` |
| 切读 | 用量聚合 `groupBy:'model'` 按 `account_id + provider + model` 分桶；花费分析读 `account_id`（缺列老库回退按 `model_key` 解析） |

## 1. 现状（调研）

- `model.yaml` 账号条目只有 `{ type, name, data.value }`，没有稳定 id；`model_key = account@provider/model` 里的 `account` 是**账号名**（`@diy-agent/model-runtime` 的 `parseModelKey`）。
- 三张记账表都有 `model_key TEXT`：`agent_bots.model_key`（模型覆盖）、`agent_turn_requests.model_key`（每请求一行）、`agent_turns.model_key`（每轮结算）。
- 用量 / 费用聚合从 `model_key` 或 `pricing` 快照（`providerId` / `modelId`）推账号；改名或删账号后旧行的 `model_key` 还是旧名字 → 聚不在一起，同名重加还会把新旧账混为一谈。
- 本机生产库（2026-12-29 只读核对）：非空的旧 `model_key` 的 `(provider, account)` 全部落在 `model.yaml` 现有账号上（三表映射缺口为 0）；`agent_turns` 另有历史 `model_key IS NULL` 的轮（保持 NULL）。

## 2. 目标模型

```text
model.yaml
  stdProviders | customProviders . <providerId> . accounts[]:
    { type, name, account_id: "ma_<24 hex>", data: { value } }
                     │  (providerId, name) ⇄ account_id
                     ▼
agent_bots / agent_turn_requests / agent_turns
  model_key  = 展示快照（account@provider/model，按当时的账号名；不回写）
  account_id = 稳定身份（迁移回填 + 写时双写）
```

- 身份由 `(account_id)` 认；展示与对账用 `model_key` 快照；
- 计费与聚合的键 = **`account_id + provider + model`**（provider/model 来自 `pricing` 快照，缺了从 `model_key` 解析）。

## 3. account_id 生成 / 持久化规则

- 形状 `ma_<24 位小写 hex>`（`newAccountId()` = `node:crypto.randomBytes(12)`）——**不从 key / 名字 / provider 派生**。
- 生成时机：
  - 写侧 `saveAccount`：新账号建条目时生成 `account_id`；更新已有账号（换 key）保留原 id。
  - `renameAccount`：只改 `name`，`account_id` 原样保留。
  - 读兼容：`ensureAccountIds(home)` 扫 `model.yaml`，对缺失 / 非法 / 重复的账号补（生成并原子回写；无 `model.yaml` 则不动）。`listAccountIdentities` / `resolveModelAccountId` 内部先调它 —— 旧条目首次被读到就补齐，不需要手改 YAML。
  - 迁移 155：经 `MigrationRuntime.modelAccountIdentities()` 拿映射（entity-runtime 调 `listAccountIdentities(dataRoot)` 实现）；migration 包保持零领域依赖。
- 解析：`resolveModelAccountId(home, modelKey)` 按 `parseModelKey` 同一套切分取 `(provider, account)`，在 `stdProviders` / `customProviders` 里按 `providerId` + 账号 `name` 找 `account_id`；找不到 / 格式不对 / 没配置 → `undefined`（写库落 NULL，不猜）。
- 退役语义：`removeAccount` 只删 `model.yaml` 里的账号条目（连同 key）；**不删任何历史行、不改历史 `account_id`**；同名重加是新条目 → 新 `account_id`。历史账靠 `account_id` 认身份、靠 `model_key` 快照认当时的账号名。

## 4. 迁移 155（`model-account-id`）

1. 三表加列（表存在才改）：`ALTER TABLE <table> ADD COLUMN account_id TEXT`（`agent_bots` / `agent_turn_requests` / `agent_turns`）。
2. 回填（幂等，只补 `account_id IS NULL`）：
   - 映射 = `rt.modelAccountIdentities()` → `(providerId, name) → accountId`；
   - 每表取 `DISTINCT model_key WHERE account_id IS NULL AND model_key IS NOT NULL AND model_key <> ''`；
   - 按**完整旧 `model_key`** 切出 `account@provider/model` 的 `(account, provider)`，命中映射 → `UPDATE ... SET account_id = ? WHERE model_key = ? AND account_id IS NULL`（按完整旧键做 WHERE，不按前缀模糊匹配；`model` 段不参与身份映射但保证 provider 判定完整）；
   - 缺口策略：`model_key` 为 NULL / 空 / 格式不合法 / `(provider, account)` 不在 `model.yaml`（已删账号、手写错误）→ 保持 `account_id = NULL`，`rt.log` 记每表回填数与缺口数（不阻断迁移）。
3. `done()`：存在的三表都有 `account_id` 列；`up()` 幂等（列在就跳过 ALTER，回填只补 NULL）。

### 回填验证（prod 副本）

- 本机生产库只读核对（2026-12-29）：非空旧 `model_key` 的 `(provider, account)` 全部命中 `model.yaml` 现有账号（三表映射缺口为 0）；两表无 NULL `model_key`，`agent_turns` 有历史 NULL 轮（保持 NULL）。
- 演练结果（prod 副本跑完迁移后的回填 / 缺口分布）写进 PR 正文。

## 5. 双写与切读

- **双写**（三条写路径都落 `account_id`，`model_key` 继续写）：
  - `setBotModel`：改 `model_key` 时同一条 UPDATE 写解析出的 `account_id`（清空模型时一并置 NULL）；只改 effort（`modelKey === undefined`）时两列都不动。
  - `saveSettlement`：`agent_turns` UPSERT 加 `account_id`；收尾没带 `modelKey` 的老调用方不抹掉已知值（`COALESCE`）。
  - `createTableSessionJournal` 的 `usage()`：每请求写 `agent_turn_requests.account_id`。
  - 解析失败（无 `model.yaml` / 测试里的任意 modelKey）→ `account_id = NULL`（不阻断写入）。
- **切读**：
  - `usageSummary` 的 `groupBy:'model'`：桶键按 `account_id + provider + model` 聚合；provider/model 取 `pricing` 快照（缺了从 `model_key` 快照解析）；`account_id` 缺（老行）退回 `model_key` 的账号名；桶上带可选 `accountId` / `provider` / `model`；老库缺 `account_id` / `model_key` 列时自动降级（CLI 只读打开老库不炸）。
  - 花费分析（`cost-analysis`）：读 `agent_turn_requests.account_id`（老库 / 测试 fixture 缺列时回退到现状：不读该列），`CostRequest` 带 `accountId?`；`account`（展示名）仍取 `model_key` 快照。
- **不做**（留给 u3–u5）：不改 `agent_bots` 冗余列、不改表名、不删表。

## 6. 测试

- catalog：`account_id` 生成 / 回写 / 稳定（改名、换 key、同 provider 多账号）/ 删后重加新 id / `resolveModelAccountId`（含未知账号、坏格式）。
- 迁移 155：加列 + 回填（含缺口 NULL、完整键匹配、幂等）、`done()`、与 `model.yaml` 的集成（缺失 id 生成并回写）。
- 双写：`setBotModel` / `saveSettlement` / 每请求行都写 `account_id` 且保留 `model_key` 快照。
- 切读：`usageSummary` 按 `account_id + provider + model` 分桶（同模型不同账号分开、改名后按 id 仍合一条、老行回退）；`cost-analysis` 读 `account_id`（含缺列回退）。
