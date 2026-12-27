// content-update-core 的单测：版本比较 / registry 选择 / npm 元数据解析 / 并发探测选最快。

import { describe, expect, it } from 'vitest';

import {
    compareVersions,
    distOf,
    metadataUrlOf,
    registriesOf,
    resolveLatestContent,
    type ContentFetch,
} from '../src/content-update-core';

describe('compareVersions', () => {
    it('按 x.y.z 比较，结果与语义一致', () => {
        expect(compareVersions('0.1.3', '0.1.2')).toBeGreaterThan(0);
        expect(compareVersions('0.1.2', '0.1.3')).toBeLessThan(0);
        expect(compareVersions('0.1.2', '0.1.2')).toBe(0);
        expect(compareVersions('0.2.0', '0.1.9')).toBeGreaterThan(0);
        expect(compareVersions('1.0.0', '0.9.9')).toBeGreaterThan(0);
    });

    it('预发布版小于同号正式版；预发布之间按字典序', () => {
        expect(compareVersions('0.2.0-next.1', '0.2.0')).toBeLessThan(0);
        expect(compareVersions('0.2.0', '0.2.0-next.1')).toBeGreaterThan(0);
        expect(compareVersions('0.2.0-next.2', '0.2.0-next.1')).toBeGreaterThan(0);
    });
});

describe('registriesOf', () => {
    it('缺省：npmmirror + npmjs（大陆优先，两个都试）', () => {
        expect(registriesOf({})).toEqual(['https://registry.npmmirror.com', 'https://registry.npmjs.org']);
    });

    it('显式配置覆盖（逗号分隔，去尾斜杠）', () => {
        expect(registriesOf({ DIY_UPDATE_REGISTRY: 'https://mirror.example.com/ , https://b.example.com/' })).toEqual([
            'https://mirror.example.com',
            'https://b.example.com',
        ]);
    });

    it('空串当没配（仍走缺省）', () => {
        expect(registriesOf({ DIY_UPDATE_REGISTRY: '   ' })).toHaveLength(2);
    });
});

describe('metadataUrlOf', () => {
    it('scoped 包的 / 编码成 %2f', () => {
        expect(metadataUrlOf('https://registry.npmjs.org/')).toBe('https://registry.npmjs.org/@diy-agent%2fapp-diy');
    });
});

describe('distOf', () => {
    const meta = {
        'dist-tags': { latest: '0.1.3' },
        versions: {
            '0.1.3': { dist: { tarball: 'https://registry.npmjs.org/@diy-agent/app-diy/-/app-diy-0.1.3.tgz', integrity: 'sha512-abc' } },
        },
    };

    it('取 dist-tags.latest 对应的 tarball 与 integrity', () => {
        expect(distOf(meta)).toEqual({
            version: '0.1.3',
            tarball: 'https://registry.npmjs.org/@diy-agent/app-diy/-/app-diy-0.1.3.tgz',
            integrity: 'sha512-abc',
        });
    });

    it('形状不对 → null（不抛）', () => {
        expect(distOf(null)).toBeNull();
        expect(distOf({})).toBeNull();
        expect(distOf({ 'dist-tags': { latest: '1.0.0' }, versions: {} })).toBeNull();
    });
});

describe('resolveLatestContent（并发探测选最快）', () => {
    const metaOf = (version: string): unknown => ({
        'dist-tags': { latest: version },
        versions: { [version]: { dist: { tarball: `https://x/${version}.tgz` } } },
    });

    it('两个 registry 并发：慢的那个被 abort，快的胜出', async () => {
        const aborted: string[] = [];
        const fake: ContentFetch = (url, init) =>
            new Promise((resolve, reject) => {
                const slow = url.includes('npmmirror');
                const timer = setTimeout(
                    () => resolve({ ok: true, status: 200, json: async () => metaOf(slow ? '0.0.1' : '0.1.3') }),
                    slow ? 500 : 5,
                );
                init?.signal?.addEventListener('abort', () => {
                    clearTimeout(timer);
                    aborted.push(url);
                    reject(new Error('aborted'));
                });
            });

        const got = await resolveLatestContent({ registries: registriesOf({}), fetch: fake, timeoutMs: 1000 });
        expect(got.registry).toBe('https://registry.npmjs.org');
        expect(got.dist.version).toBe('0.1.3');
        expect(aborted.some((url) => url.includes('npmmirror'))).toBe(true);
    });

    it('一个失败一个成功：用成功的那个', async () => {
        const fake: ContentFetch = async (url) => {
            if (url.includes('npmmirror')) return { ok: false, status: 502, json: async () => ({}) };
            return { ok: true, status: 200, json: async () => metaOf('0.1.4') };
        };
        const got = await resolveLatestContent({ registries: registriesOf({}), fetch: fake, timeoutMs: 1000 });
        expect(got.registry).toBe('https://registry.npmjs.org');
        expect(got.dist.version).toBe('0.1.4');
    });

    it('全失败 → 抛错且带各源原因', async () => {
        const fake: ContentFetch = async () => {
            throw new Error('ENOTFOUND');
        };
        await expect(
            resolveLatestContent({ registries: registriesOf({}), fetch: fake, timeoutMs: 1000 }),
        ).rejects.toThrow(/更新源都不可用.*ENOTFOUND/);
    });

    it('显式配置只有一个源 → 只请求它（不并发探测）', async () => {
        const seen: string[] = [];
        const fake: ContentFetch = async (url) => {
            seen.push(url);
            return { ok: true, status: 200, json: async () => metaOf('0.1.5') };
        };
        const registries = registriesOf({ DIY_UPDATE_REGISTRY: 'https://mirror.example.com' });
        const got = await resolveLatestContent({ registries, fetch: fake, timeoutMs: 1000 });
        expect(seen).toEqual(['https://mirror.example.com/@diy-agent%2fapp-diy']);
        expect(got.registry).toBe('https://mirror.example.com');
    });
});
