// api-domain-desc.test.ts —— `vars.api` 的域摘要表（`API_DOMAIN_DESC`）不能漏域 / 多域。
//
// 为什么要它：`vars.api` 的每行形如「域摘要 — 方法路径」；摘要来自这张表（经
// `apiHelpOf({ groupDescOf })` 挂到清单项上）。diy2Api 增一个域忘了写摘要 ⇒ 模型看到的
// 那行没说明（只能再调 apiHelp）；删域忘了删表 ⇒ 表里躺死行。两向都钉住。
import { describe, expect, it } from 'vitest';

import { _flattenRouter } from '@diy-agent/rpc';

import { API_DOMAIN_DESC, diy2Api } from '../src/api';

/** diy2Api 的一级域（剥掉挂载前缀 `diy2.`；取 `path` 第一段，sort 去重） */
function domainsOf(): string[] {
    const paths = Object.keys(_flattenRouter(diy2Api)).map((p) => p.replace(/^diy2\./, ''));
    return [...new Set(paths.map((p) => (p.includes('.') ? p.slice(0, p.indexOf('.')) : p)))].sort();
}

describe('API_DOMAIN_DESC（vars.api 域摘要表）', () => {
    it('diy2Api 的每个一级域都有一句摘要（不漏）', () => {
        const missing = domainsOf().filter((domain) => !(domain in API_DOMAIN_DESC));
        expect(missing).toEqual([]);
    });

    it('表里没有不存在的域（不多）', () => {
        const known = new Set(domainsOf());
        const extra = Object.keys(API_DOMAIN_DESC).filter((domain) => !known.has(domain));
        expect(extra).toEqual([]);
    });

    it('摘要是一句非空单行（不写多行、不写空串）', () => {
        for (const [domain, desc] of Object.entries(API_DOMAIN_DESC)) {
            expect(desc.length, domain).toBeGreaterThan(4);
            expect(desc, domain).not.toContain('\n');
        }
    });
});
