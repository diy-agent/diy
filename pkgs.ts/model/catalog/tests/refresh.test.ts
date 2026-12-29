// refresh.test.ts —— 多来源刷新（refreshSources → refreshSource）：
//   · 每个 URL 来源独立缓存 sources/<id>.json + .etag；
//   · 304 = 不写；非 2xx / 网络错 = failed（不抛）；
//   · 本地 file 来源不刷新；enabled: false 的来源跳过。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dump as dumpYaml } from 'js-yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { refreshSources } from '../src/index.js';

function makeHome(sources: unknown[]): string {
    const home = mkdtempSync(join(tmpdir(), 'model-catalog-refresh-'));
    mkdirSync(join(home, 'sources'), { recursive: true });
    writeFileSync(join(home, 'config.yaml'), dumpYaml({ sources }), 'utf-8');
    return home;
}

interface Call {
    url: string;
    ifNoneMatch: string | null;
}

const originalFetch = globalThis.fetch;

function mockFetch(handler: (call: Call) => Response | Promise<Response>): Call[] {
    const calls: Call[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const headers = new Headers(init?.headers ?? {});
        const call = { url, ifNoneMatch: headers.get('if-none-match') };
        calls.push(call);
        return handler(call);
    }) as typeof globalThis.fetch;
    return calls;
}

afterEach(() => {
    globalThis.fetch = originalFetch;
});

describe('refreshSources', () => {
    it('拉 URL 来源写 sources/<id>.json + .etag（首次不带 If-None-Match）', async () => {
        const home = makeHome([{ id: 'gw', url: 'https://gw.example/models.json' }]);
        const body = JSON.stringify({ gw: { id: 'gw', api: 'https://gw.example/v1', models: {} } });
        const calls = mockFetch(
            () =>
                new Response(body, {
                    status: 200,
                    headers: { 'content-type': 'application/json', etag: '"v1"' },
                }),
        );

        const results = await refreshSources(home, { only: ['gw'] });
        expect(results).toHaveLength(1);
        expect(results[0]).toMatchObject({ id: 'gw', state: 'updated', providers: 1 });
        expect(calls).toEqual([{ url: 'https://gw.example/models.json', ifNoneMatch: null }]);
        expect(readFileSync(join(home, 'sources', 'gw.json'), 'utf-8')).toBe(body);
        expect(readFileSync(join(home, 'sources', 'gw.etag'), 'utf-8')).toBe('"v1"');
    });

    it('304 ⇒ state unchanged，不写文件（带上次的 ETag 去请求）', async () => {
        const home = makeHome([{ id: 'gw', url: 'https://gw.example/models.json' }]);
        writeFileSync(join(home, 'sources', 'gw.json'), '{"keep":1}', 'utf-8');
        writeFileSync(join(home, 'sources', 'gw.etag'), '"v1"', 'utf-8');
        const calls = mockFetch(() => new Response(null, { status: 304 }));

        const results = await refreshSources(home, { only: ['gw'] });
        expect(results[0]).toMatchObject({ id: 'gw', state: 'unchanged' });
        expect(calls).toEqual([{ url: 'https://gw.example/models.json', ifNoneMatch: '"v1"' }]);
        expect(readFileSync(join(home, 'sources', 'gw.json'), 'utf-8')).toBe('{"keep":1}');
    });

    it('非 2xx ⇒ failed（不抛），既有缓存文件不动', async () => {
        const home = makeHome([{ id: 'gw', url: 'https://gw.example/models.json' }]);
        writeFileSync(join(home, 'sources', 'gw.json'), '{"keep":1}', 'utf-8');
        mockFetch(() => new Response('nope', { status: 503 }));

        const results = await refreshSources(home, { only: ['gw'] });
        expect(results[0]).toMatchObject({ id: 'gw', state: 'failed' });
        expect(results[0]?.error).toContain('503');
        expect(readFileSync(join(home, 'sources', 'gw.json'), 'utf-8')).toBe('{"keep":1}');
    });

    it('响应不是对象 / 不是 JSON ⇒ failed（不写缓存）', async () => {
        const home = makeHome([{ id: 'gw', url: 'https://gw.example/models.json' }]);
        mockFetch(() => new Response('[1,2,3]', { status: 200 }));
        const results = await refreshSources(home, { only: ['gw'] });
        expect(results[0]?.state).toBe('failed');
        expect(existsSync(join(home, 'sources', 'gw.json'))).toBe(false);
    });

    it('网络抛错 ⇒ failed（不抛）', async () => {
        const home = makeHome([{ id: 'gw', url: 'https://gw.example/models.json' }]);
        mockFetch(() => {
            throw new Error('ECONNRESET');
        });
        const results = await refreshSources(home, { only: ['gw'] });
        expect(results[0]).toMatchObject({ id: 'gw', state: 'failed' });
        expect(results[0]?.error).toContain('ECONNRESET');
    });

    it('本地 file 来源不刷新；disabled 的 URL 来源跳过', async () => {
        const home = makeHome([
            { id: 'local', file: 'sources/local.json' },
            { id: 'off', url: 'https://off.example/models.json', enabled: false },
        ]);
        const calls = mockFetch(() => new Response('{}', { status: 200 }));
        const results = await refreshSources(home);
        // 只剩内置 models.dev 会发起请求（`only` 未给时拉全部 enabled 的 URL 来源）
        expect(results.map((r) => r.id)).toEqual(['models.dev']);
        expect(calls.map((c) => c.url)).toEqual([expect.stringContaining('http')]);
    });
});
