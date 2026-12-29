// identities.ts — model.yaml 账号的稳定身份（B1）：`account_id` 的补齐 / 列清单 / 按 model_key 解析。
//
// 口径（docs/plans/2026-12-29-model-account-id-b1.md）：
//   · 身份独立随机生成（`ma_<24 hex>`，见 account-id.ts），**不从 key / 名字 / provider 派生**；
//   · 改名 / 换 key / 同 provider 多账号：id 不变；删账号 = 退役（不删历史行、不复用旧 id）；
//   · 老条目没有 `account_id`：读到时**生成并回写** model.yaml（原子写，一次补齐所有缺失）；
//     没有 model.yaml 时什么都不写（读侧不凭空造配置）。
//
// 这里只碰 `model.yaml` 的账号条目；不改其它字段、不碰 key 值（不读 `data.value`）。

import { join } from 'node:path';
import { isAccountId, newAccountId } from './account-id.js';
import type { ModelAccountIdentity } from './types.js';
import { readDoc, writeDoc } from './write.js';

type Rec = Record<string, unknown>;

const GROUPS: ReadonlyArray<{ readonly kind: 'std' | 'custom'; readonly key: string }> = [
    { kind: 'std', key: 'stdProviders' },
    { kind: 'custom', key: 'customProviders' },
];

interface AccountRow {
    readonly kind: 'std' | 'custom';
    readonly providerId: string;
    readonly name: string;
    readonly entry: Rec;
}

/** `account@provider/model` → 账号段与 provider 段；格式不对 = undefined（与 parseModelKey 同一套切分） */
export function accountRefOf(modelKey: string): { account: string; provider: string } | undefined {
    const at = modelKey.indexOf('@');
    const slash = modelKey.indexOf('/', at + 1);
    if (at <= 0 || slash <= at + 1 || slash === modelKey.length - 1) return undefined;
    return { account: modelKey.slice(0, at), provider: modelKey.slice(at + 1, slash) };
}

/** 扫出 model.yaml 里全部账号条目（按配置顺序） */
function accountRows(doc: Rec): AccountRow[] {
    const out: AccountRow[] = [];
    for (const group of GROUPS) {
        const providers = asRecord(doc[group.key]);
        if (providers === null) continue;
        for (const [providerId, rawProvider] of Object.entries(providers)) {
            const provider = asRecord(rawProvider);
            if (provider === null || !Array.isArray(provider['accounts'])) continue;
            (provider['accounts'] as unknown[]).forEach((rawAccount, index) => {
                const entry = asRecord(rawAccount);
                if (entry === null) return;
                const name = typeof entry['name'] === 'string' ? entry['name'] : String(index);
                out.push({ kind: group.kind, providerId, name, entry });
            });
        }
    }
    return out;
}

/**
 * 补齐 model.yaml 里缺失 / 非法 / 重复的 `account_id` 并原子回写。
 *
 * 返回 `changed`（补了几条）与 `total`（账号总数）。幂等：全都有合法且不重复的 id 时不写文件。
 */
export function ensureAccountIds(home: string): { changed: number; total: number } {
    const path = join(home, 'model.yaml');
    const { doc, changed } = ensuredDoc(path);
    return { changed, total: accountRows(doc).length };
}

/** 读 model.yaml（必要时补 id 并回写），返回补齐后的文档 */
function ensuredDoc(path: string): { doc: Rec; changed: number } {
    const doc = readDoc(path);
    const rows = accountRows(doc);
    if (rows.length === 0) return { doc, changed: 0 };
    // 已用过的合法 id：先出现的保留；后来的重复 / 缺失 / 非法 → 重新生成
    const seen = new Set<string>();
    let changed = 0;
    for (const row of rows) {
        const current = row.entry['account_id'];
        if (isAccountId(current) && !seen.has(current)) {
            seen.add(current);
            continue;
        }
        let next = newAccountId();
        while (seen.has(next)) next = newAccountId();
        row.entry['account_id'] = next;
        seen.add(next);
        changed += 1;
    }
    if (changed > 0) writeDoc(path, doc);
    return { doc, changed };
}

/**
 * 列出 model.yaml 的全部账号身份（`provider × account → account_id`）。
 *
 * 缺 `account_id` 的老条目在这里补齐并回写（读时兼容）；没有 model.yaml = 空表。
 */
export function listAccountIdentities(home: string): ModelAccountIdentity[] {
    const { doc } = ensuredDoc(join(home, 'model.yaml'));
    return accountRows(doc).map((row) => ({
        kind: row.kind,
        providerId: row.providerId,
        name: row.name,
        accountId: String(row.entry['account_id']),
    }));
}

/**
 * 按完整旧 `model_key`（`account@provider/model`）解析账号的稳定 id。
 *
 * 找不到（没有 model.yaml / provider 或账号不在配置里 / 格式不对）⇒ `undefined`（不猜）。
 * 命中的老条目会顺手补齐 `account_id` 并回写。
 */
export function resolveModelAccountId(home: string, modelKey: string | null | undefined): string | undefined {
    if (typeof modelKey !== 'string' || modelKey.trim() === '') return undefined;
    const ref = accountRefOf(modelKey.trim());
    if (ref === undefined) return undefined;
    const { doc } = ensuredDoc(join(home, 'model.yaml'));
    const hit = accountRows(doc).find((row) => row.providerId === ref.provider && row.name === ref.account);
    return hit === undefined ? undefined : String(hit.entry['account_id']);
}

function asRecord(value: unknown): Rec | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Rec) : null;
}
