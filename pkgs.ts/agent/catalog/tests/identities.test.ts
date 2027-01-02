// identities.test.ts —— model.yaml 账号的稳定身份（B1）。
//
// 锁住的口径（docs/plans/2026-12-29-model-account-id-b1.md）：
//   · account_id 独立生成（ma_<24 hex>），老条目首读补齐并原子回写；
//   · 改名 / 换 key / 同 provider 多账号：id 不变；
//   · 删账号 = 退役：历史 id 不复用，同名重加是新身份；
//   · resolveModelAccountId 按完整 model_key（account@provider/model）解析，未知 = undefined。
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
    ensureAccountIds,
    isAccountId,
    listAccountIdentities,
    removeAccount,
    renameAccount,
    resolveModelAccountId,
    saveAccount,
} from '../src/index.js';

function makeHome(model?: string): string {
    const home = mkdtempSync(join(tmpdir(), 'model-catalog-identities-'));
    if (model !== undefined) writeFileSync(join(home, 'config.yaml'), model, 'utf-8');
    return home;
}

const MODEL = `stdProviders:
  acme:
    accounts:
      - type: apiKey
        name: one
        data:
          value: sk-one
      - type: apiKey
        name: two
        data:
          value: sk-two
customProviders:
  goat:
    accounts:
      - type: apiKey
        name: main
        data:
          value: sk-goat
`;

interface ModelDoc {
    stdProviders?: Record<string, { accounts?: Array<{ name?: string; account_id?: string; data?: { value?: string } }> }>;
    customProviders?: Record<string, { accounts?: Array<{ name?: string; account_id?: string }> }>;
}

function readModel(home: string): ModelDoc {
    return loadYaml(readFileSync(join(home, 'config.yaml'), 'utf-8')) as ModelDoc;
}

describe('ensureAccountIds / listAccountIdentities', () => {
    it('老条目（没有 account_id）首读生成并回写；再读不变（幂等）', () => {
        const home = makeHome(MODEL);
        const first = ensureAccountIds(home);
        expect(first).toEqual({ changed: 3, total: 3 });

        const doc = readModel(home);
        const ids = [
            doc.stdProviders?.acme?.accounts?.[0]?.account_id,
            doc.stdProviders?.acme?.accounts?.[1]?.account_id,
            doc.customProviders?.goat?.accounts?.[0]?.account_id,
        ];
        for (const id of ids) expect(isAccountId(id)).toBe(true);
        expect(new Set(ids).size).toBe(3);

        // 键值原样保留（不碰 data.value）
        expect(doc.stdProviders?.acme?.accounts?.[0]?.data?.value).toBe('sk-one');

        expect(ensureAccountIds(home)).toEqual({ changed: 0, total: 3 });
        const second = readModel(home);
        expect(second.stdProviders?.acme?.accounts?.map((a) => a.account_id)).toEqual(
            doc.stdProviders?.acme?.accounts?.map((a) => a.account_id),
        );
    });

    it('listAccountIdentities：provider × 账号 → 稳定 id（含 std / custom 两组）', () => {
        const home = makeHome(MODEL);
        const identities = listAccountIdentities(home);
        expect(identities.map((item) => `${item.kind}/${item.providerId}/${item.name}`)).toEqual([
            'std/acme/one',
            'std/acme/two',
            'custom/goat/main',
        ]);
        for (const item of identities) expect(isAccountId(item.accountId)).toBe(true);
        expect(new Set(identities.map((item) => item.accountId)).size).toBe(3);
    });

    it('重复 / 非法的 account_id 被修掉（先出现的保留，后来者重新生成）', () => {
        const home = makeHome(`stdProviders:
  acme:
    accounts:
      - type: apiKey
        name: a
        account_id: ma_0123456789abcdef01234567
        data: { value: sk-a }
      - type: apiKey
        name: b
        account_id: ma_0123456789abcdef01234567
        data: { value: sk-b }
      - type: apiKey
        name: c
        account_id: not-an-id
        data: { value: sk-c }
`);
        expect(ensureAccountIds(home)).toEqual({ changed: 2, total: 3 });
        const accounts = readModel(home).stdProviders?.acme?.accounts ?? [];
        expect(accounts[0]?.account_id).toBe('ma_0123456789abcdef01234567');
        expect(isAccountId(accounts[1]?.account_id)).toBe(true);
        expect(accounts[1]?.account_id).not.toBe(accounts[0]?.account_id);
        expect(isAccountId(accounts[2]?.account_id)).toBe(true);
    });

    it('没有 model.yaml：什么都不写（不凭空造配置）', () => {
        const home = makeHome();
        expect(ensureAccountIds(home)).toEqual({ changed: 0, total: 0 });
        expect(listAccountIdentities(home)).toEqual([]);
        expect(resolveModelAccountId(home, 'one@acme/m1')).toBeUndefined();
        expect(existsSync(join(home, 'config.yaml'))).toBe(false);
    });
});

describe('稳定性：改名 / 换 key / 多账号 / 退役', () => {
    it('换 key（saveAccount 同名）不改 id', () => {
        const home = makeHome(MODEL);
        const before = resolveModelAccountId(home, 'one@acme/m1');
        expect(before).toBeDefined();
        saveAccount(home, { providerId: 'acme', name: 'one', value: 'sk-rotated' });
        expect(resolveModelAccountId(home, 'one@acme/m1')).toBe(before);
    });

    it('改名（renameAccount）不改 id；旧名字解析不到、新名字解析到同一个 id', () => {
        const home = makeHome(MODEL);
        const before = resolveModelAccountId(home, 'one@acme/m1');
        renameAccount(home, 'acme', 'one', 'renamed');
        expect(resolveModelAccountId(home, 'renamed@acme/m1')).toBe(before);
        expect(resolveModelAccountId(home, 'one@acme/m1')).toBeUndefined();
    });

    it('同 provider 多账号（双 key）：各是各的 id，互不影响', () => {
        const home = makeHome(MODEL);
        const one = resolveModelAccountId(home, 'one@acme/m1');
        const two = resolveModelAccountId(home, 'two@acme/m1');
        expect(one).toBeDefined();
        expect(two).toBeDefined();
        expect(one).not.toBe(two);
        // 再加第三个账号（新 key）也是新 id
        saveAccount(home, { providerId: 'acme', name: 'three', value: 'sk-three' });
        const three = resolveModelAccountId(home, 'three@acme/m1');
        expect(three).toBeDefined();
        expect(three).not.toBe(one);
        expect(three).not.toBe(two);
        expect(resolveModelAccountId(home, 'one@acme/m1')).toBe(one);
    });

    it('删账号 = 退役：同名重加是新 id（不复用旧 id）', () => {
        const home = makeHome(MODEL);
        const before = resolveModelAccountId(home, 'one@acme/m1');
        removeAccount(home, 'acme', 'one');
        expect(resolveModelAccountId(home, 'one@acme/m1')).toBeUndefined();
        saveAccount(home, { providerId: 'acme', name: 'one', value: 'sk-again' });
        const after = resolveModelAccountId(home, 'one@acme/m1');
        expect(after).toBeDefined();
        expect(after).not.toBe(before);
        // 另一个账号不受影响
        const two = resolveModelAccountId(home, 'two@acme/m1');
        expect(two).toBeDefined();
        expect(two).not.toBe(after);
    });
});

describe('resolveModelAccountId：按完整 model_key 解析', () => {
    it('账号名 + provider 都匹配才算；未知 provider / 未知账号 / 坏格式 = undefined', () => {
        const home = makeHome(MODEL);
        expect(resolveModelAccountId(home, 'one@acme/deepseek/deepseek-v4.1-flash')).toBe(
            resolveModelAccountId(home, 'one@acme/m1'),
        );
        // 账号名相同但在别的 provider（acme 的 one 不是 goat 的 one）
        expect(resolveModelAccountId(home, 'one@goat/m1')).toBeUndefined();
        expect(resolveModelAccountId(home, 'nobody@acme/m1')).toBeUndefined();
        expect(resolveModelAccountId(home, 'no-at-sign')).toBeUndefined();
        expect(resolveModelAccountId(home, '@acme/m1')).toBeUndefined();
        expect(resolveModelAccountId(home, 'one@acme')).toBeUndefined();
        expect(resolveModelAccountId(home, '')).toBeUndefined();
        expect(resolveModelAccountId(home, null)).toBeUndefined();
    });
});
