import type { Migration, MigrationRuntime } from './types.js';

/**
 * 模型账号稳定身份 B1（2026-12-29，Work #256 u2；设计 docs/plans/2026-12-29-model-account-id-b1.md）。
 *
 * 三张记账表加 `account_id TEXT`，并按**完整旧 `model_key`**（`account@provider/model`）回填：
 *   · 身份映射来自 model.yaml 的账号条目（宿主经 `rt.modelAccountIdentities()` 提供 ——
 *     entity-runtime 调 `@diy-agent/model-catalog` 的 listAccountIdentities，顺便把缺失的
 *     `account_id` 生成并回写 model.yaml；migration 包保持零领域依赖）；
 *   · 对每个不同的旧 model_key 解析 `(account, provider)`，命中映射后
 *     `UPDATE ... WHERE model_key = ?`（完整旧键匹配，不按前缀模糊）；model 段不参与身份映射；
 *   · 缺口（model_key 为 NULL / 空 / 格式不对 / 账号已不在 model.yaml）保持 `account_id = NULL`，
 *     每表的回填数与缺口数记进 `rt.log`（不阻断迁移）；
 *   · 旧 `model_key` 列原样保留（历史展示快照，不回写）。
 *
 * 幂等：列已存在就跳过 ALTER；回填只补 `account_id IS NULL`。
 */
const TABLES = ['agent_bots', 'agent_turn_requests', 'agent_turns'] as const;

/** `account@provider/model` → (account, provider)；格式不对 = undefined（与 parseModelKey 同一套切分） */
function parseAccountRef(modelKey: string): { account: string; provider: string } | undefined {
    const at = modelKey.indexOf('@');
    const slash = modelKey.indexOf('/', at + 1);
    if (at <= 0 || slash <= at + 1 || slash === modelKey.length - 1) return undefined;
    return { account: modelKey.slice(0, at), provider: modelKey.slice(at + 1, slash) };
}

function hasColumn(rt: MigrationRuntime, table: string, column: string): boolean {
    return rt.hasTable(table) && rt.columns(table).has(column);
}

function countOf(rt: MigrationRuntime, sql: string): number {
    const row = rt.db.prepare(sql).get() as { n?: unknown } | undefined;
    return Number(row?.n ?? 0);
}

export const migration: Migration = {
    id: 'model-account-id',
    title: '模型账号稳定身份：agent_bots / agent_turn_requests / agent_turns +account_id + 按旧 model_key 回填',
    plan: {
        from: '三表只有可变的 model_key（account@provider/model），没有稳定账号身份',
        to: '三表有 account_id（model.yaml 账号的 ma_… id）并按完整旧 model_key 回填；model_key 保留为历史展示快照',
        note: '加列 + 回填（幂等）；映射自 model.yaml，账号对不上的行保持 NULL（缺口计数不阻断）',
        rows: (rt: MigrationRuntime) =>
            TABLES.reduce((sum, table) => {
                if (!rt.hasTable(table)) return sum;
                const where = hasColumn(rt, table, 'account_id')
                    ? 'model_key IS NOT NULL AND model_key <> \'\' AND account_id IS NULL'
                    : "model_key IS NOT NULL AND model_key <> ''";
                return sum + countOf(rt, `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`);
            }, 0),
    },
    done: (rt) =>
        TABLES.every((table) => !rt.hasTable(table) || rt.columns(table).has('account_id')),
    up: (rt) => {
        rt.transaction(() => {
            // 1. 加列（表存在才改；已有就跳过）
            for (const table of TABLES) {
                if (rt.hasTable(table) && !rt.columns(table).has('account_id')) {
                    rt.db.exec(`ALTER TABLE ${table} ADD COLUMN account_id TEXT`);
                }
            }

            // 2. 按完整旧 model_key 回填（只补 NULL）
            const identities = rt.modelAccountIdentities?.() ?? [];
            const idOf = new Map<string, string>();
            for (const item of identities) idOf.set(`${item.providerId}\u0000${item.name}`, item.accountId);

            const parts: string[] = [];
            for (const table of TABLES) {
                if (!rt.hasTable(table)) continue;
                const keys = rt.db
                    .prepare(
                        `SELECT DISTINCT model_key AS k FROM ${table} ` +
                            "WHERE account_id IS NULL AND model_key IS NOT NULL AND model_key <> ''",
                    )
                    .all() as Array<{ k?: unknown }>;
                const update = rt.db.prepare(
                    `UPDATE ${table} SET account_id = ? WHERE model_key = ? AND account_id IS NULL`,
                );
                const gapCount = rt.db.prepare(
                    `SELECT COUNT(*) AS n FROM ${table} WHERE model_key = ? AND account_id IS NULL`,
                );
                let backfilled = 0;
                let gaps = 0;
                for (const row of keys) {
                    const key = String(row.k ?? '');
                    const ref = parseAccountRef(key);
                    const accountId = ref === undefined ? undefined : idOf.get(`${ref.provider}\u0000${ref.account}`);
                    if (accountId === undefined) {
                        gaps += Number((gapCount.get(key) as { n?: unknown } | undefined)?.n ?? 0);
                        continue;
                    }
                    backfilled += Number(update.run(accountId, key).changes);
                }
                const nullKeys = countOf(
                    rt,
                    `SELECT COUNT(*) AS n FROM ${table} WHERE account_id IS NULL AND (model_key IS NULL OR model_key = '')`,
                );
                parts.push(`${table}: 回填 ${String(backfilled)}，映射缺口 ${String(gaps)}，无 model_key ${String(nullKeys)}`);
            }
            rt.log(`model-account-id：${parts.join('；')}`);
        });
    },
};
