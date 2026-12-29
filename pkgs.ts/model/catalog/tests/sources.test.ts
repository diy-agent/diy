// sources.test.ts —— 多来源合并 / 同名规则 / 来源出错不阻断（docs/plans/2026-12-29-model-sources.md §3）
//
// 口径（2026-12-29 用户拍板）：
//   · 不同来源之间不允许同名 provider；默认 models.dev 最高优先（同名 → 不采用 + 报错）；
//   · 两个非 models.dev 来源同名：先到者采用，后到者不采用 + 报错；
//   · 单来源 / 单 provider 出错不阻断其它来源；错误进该来源 issues（带 providerId），不静默吞。

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dump as dumpYaml, load as loadYaml } from 'js-yaml';
import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { listSources, loadSpecLayer, readSourceProvider } from '../src/index.js';

/** 造一个临时模型配置目录（`<数据根>/model`） */
function makeModelHome(files: {
    sources?: unknown;
    snapshot?: unknown;
    custom?: unknown;
    sourceFiles?: Record<string, string>;
} = {}): string {
    const home = mkdtempSync(join(tmpdir(), 'model-catalog-sources-'));
    mkdirSync(join(home, 'sources'), { recursive: true });
    const config: Record<string, unknown> = {};
    if (files.sources !== undefined) config['sources'] = files.sources;
    if (Object.keys(config).length > 0) writeFileSync(join(home, 'config.yaml'), dumpYaml(config), 'utf-8');
    if (files.snapshot !== undefined) {
        writeFileSync(join(home, 'sources', 'models.dev.json'), JSON.stringify(files.snapshot), 'utf-8');
    }
    if (files.custom !== undefined) {
        writeFileSync(join(home, 'sources', 'custom.json'), JSON.stringify(files.custom), 'utf-8');
    }
    for (const [name, content] of Object.entries(files.sourceFiles ?? {})) {
        writeFileSync(join(home, 'sources', name), content, 'utf-8');
    }
    return home;
}

function provider(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        id,
        name: id,
        npm: '@ai-sdk/openai-compatible',
        api: `https://${id}.example/v1`,
        models: { 'm-1': { id: 'm-1', name: 'M1', limit: { context: 1000 } } },
        ...extra,
    };
}

/** 只看给定目录里的来源层（把 config.yaml 的 sources 一并喂给 loadSpecLayer —— 与 catalog 读侧同一入口） */
function layerOf(home: string) {
    const configPath = join(home, 'config.yaml');
    const raw = existsSync(configPath)
        ? (loadYaml(readFileSync(configPath, 'utf-8')) as Record<string, unknown> | null)
        : null;
    return loadSpecLayer(home, { env: {} }, raw?.['sources']);
}

describe('来源合并', () => {
    it('内置 models.dev + custom + 本地 file 导入来源：规格并进来，sourceOf 标归属', () => {
        const home = makeModelHome({
            snapshot: { acme: provider('acme') },
            custom: { goat: provider('goat') },
            sourceFiles: { 'team.json': JSON.stringify({ team: provider('team') }) },
            sources: [{ id: 'team', file: 'sources/team.json' }],
        });
        const layer = layerOf(home);
        expect(Object.keys(layer.providers).sort()).toEqual(['acme', 'goat', 'team']);
        expect(layer.sourceOf['acme']).toBe('models.dev');
        expect(layer.sourceOf['goat']).toBe('custom');
        expect(layer.sourceOf['team']).toBe('team');
        expect(layer.sources.find((s) => s.id === 'models.dev')?.providerCount).toBe(1);
        expect(layer.sources.find((s) => s.id === 'custom')?.providerCount).toBe(1);
        expect(layer.sources.find((s) => s.id === 'team')).toMatchObject({ state: 'ok', providerCount: 1 });
    });

    it('URL 导入来源读缓存文件 sources/<id>.json（origin = cache）', () => {
        const home = makeModelHome({
            snapshot: {},
            sourceFiles: { 'gw.json': JSON.stringify({ gw: provider('gw') }) },
            sources: [{ id: 'gw', url: 'https://gw.example/models.dev.json' }],
        });
        const layer = layerOf(home);
        expect(layer.sourceOf['gw']).toBe('gw');
        expect(layer.sources.find((s) => s.id === 'gw')).toMatchObject({ state: 'ok', origin: 'cache' });
    });

    it('没有 custom.json = 空集（正常，不是错）', () => {
        const home = makeModelHome({ snapshot: {} });
        const sources = listSources(home, { env: {} });
        expect(sources.find((s) => s.id === 'custom')).toMatchObject({ state: 'ok', providerCount: 0 });
    });
});

describe('同名规则', () => {
    it('其它来源与默认 models.dev 同名 → 不采用 + 报错带 providerId', () => {
        const home = makeModelHome({
            snapshot: { acme: provider('acme') },
            custom: { acme: provider('acme', { api: 'https://override.example/v1' }) },
        });
        const layer = layerOf(home);
        // 采用 models.dev 那份
        expect(layer.sourceOf['acme']).toBe('models.dev');
        expect(layer.providers['acme']?.['api']).toBe('https://acme.example/v1');
        const custom = layer.sources.find((s) => s.id === 'custom')!;
        expect(custom.state).toBe('error');
        expect(custom.providerCount).toBe(0);
        expect(custom.issues).toEqual([
            { providerId: 'acme', message: '来源 "custom" 的 provider "acme" 与默认 models.dev 同名，不采用' },
        ]);
    });

    it('两个非 models.dev 来源同名：先到者（custom）采用，导入来源不采用 + 报错', () => {
        const home = makeModelHome({
            snapshot: {},
            custom: { dup: provider('dup', { api: 'https://custom-dup.example/v1' }) },
            sourceFiles: { 'bar.json': JSON.stringify({ dup: provider('dup', { api: 'https://bar.example/v1' }) }) },
            sources: [{ id: 'bar', file: 'sources/bar.json' }],
        });
        const layer = layerOf(home);
        expect(layer.sourceOf['dup']).toBe('custom');
        expect(layer.providers['dup']?.['api']).toBe('https://custom-dup.example/v1');
        const bar = layer.sources.find((s) => s.id === 'bar')!;
        expect(bar.state).toBe('error');
        expect(bar.issues).toEqual([{ providerId: 'dup', message: '来源 "bar" 的 provider "dup" 与来源 "custom" 同名，不采用' }]);
    });

    it('两个导入来源同名：按 config 顺序先到者采用', () => {
        const home = makeModelHome({
            snapshot: {},
            sourceFiles: {
                'first.json': JSON.stringify({ shared: provider('shared', { api: 'https://first.example/v1' }) }),
                'second.json': JSON.stringify({ shared: provider('shared', { api: 'https://second.example/v1' }) }),
            },
            sources: [
                { id: 'first', file: 'sources/first.json' },
                { id: 'second', file: 'sources/second.json' },
            ],
        });
        const layer = layerOf(home);
        expect(layer.sourceOf['shared']).toBe('first');
        expect(layer.providers['shared']?.['api']).toBe('https://first.example/v1');
        const second = layer.sources.find((s) => s.id === 'second')!;
        expect(second.state).toBe('error');
        expect(second.issues[0]?.providerId).toBe('shared');
    });

    it('models.dev 被禁用 → 不参与同名判定（其它来源的同名 provider 正常采用）', () => {
        const home = makeModelHome({
            snapshot: { acme: provider('acme') },
            custom: { acme: provider('acme', { api: 'https://custom-acme.example/v1' }) },
            sources: [{ id: 'models.dev', enabled: false }],
        });
        const layer = layerOf(home);
        expect(layer.sourceOf['acme']).toBe('custom');
        expect(layer.providers['acme']?.['api']).toBe('https://custom-acme.example/v1');
        expect(layer.sources.find((s) => s.id === 'models.dev')?.state).toBe('disabled');
    });
});

describe('来源出错不阻断', () => {
    it('来源 JSON 坏掉 → 该来源 error（无 providerId），其它来源照常加载', () => {
        const home = makeModelHome({
            snapshot: { acme: provider('acme') },
            sourceFiles: { 'bad.json': '{ this is not json' },
            sources: [{ id: 'bad', file: 'sources/bad.json' }],
        });
        const layer = layerOf(home);
        expect(layer.sourceOf['acme']).toBe('models.dev');
        const bad = layer.sources.find((s) => s.id === 'bad')!;
        expect(bad.state).toBe('error');
        expect(bad.issues).toHaveLength(1);
        expect(bad.issues[0]?.providerId).toBeUndefined();
        expect(bad.issues[0]?.message).toContain('JSON 解析失败');
    });

    it('顶层不是对象 → error（说明顶层必须是对象）', () => {
        const home = makeModelHome({
            snapshot: {},
            sourceFiles: { 'arr.json': '[]' },
            sources: [{ id: 'arr', file: 'sources/arr.json' }],
        });
        const arr = layerOf(home).sources.find((s) => s.id === 'arr')!;
        expect(arr.state).toBe('error');
        expect(arr.issues[0]?.message).toContain('顶层必须是对象');
    });

    it('provider 字段类型错 → 该 provider 不采用（issue 带 providerId），同来源其它 provider 照常', () => {
        const home = makeModelHome({
            snapshot: {},
            custom: {
                broken: { id: 'broken', name: 'Broken', api: 42, models: {} },
                good: provider('good'),
            },
        });
        const layer = layerOf(home);
        expect(layer.sourceOf['good']).toBe('custom');
        expect(layer.sourceOf['broken']).toBeUndefined();
        const custom = layer.sources.find((s) => s.id === 'custom')!;
        expect(custom.state).toBe('error');
        expect(custom.providerCount).toBe(1);
        expect(custom.issues[0]?.providerId).toBe('broken');
        expect(custom.issues[0]?.message).toContain('字段类型错');
    });

    it('本地 file 来源文件不存在 → error 且消息带路径', () => {
        const home = makeModelHome({
            snapshot: {},
            sources: [{ id: 'ghost', file: 'sources/ghost.json' }],
        });
        const ghost = layerOf(home).sources.find((s) => s.id === 'ghost')!;
        expect(ghost.state).toBe('error');
        expect(ghost.issues[0]?.message).toContain('ghost.json');
    });

    it('未刷新的 URL 导入来源（缓存不存在）→ error，消息说清尚未拉取', () => {
        const home = makeModelHome({
            snapshot: {},
            sources: [{ id: 'fresh', url: 'https://fresh.example/models.json' }],
        });
        const fresh = layerOf(home).sources.find((s) => s.id === 'fresh')!;
        expect(fresh.state).toBe('error');
        expect(fresh.issues[0]?.message).toContain('尚未拉取');
    });
});

describe('config.yaml 的 sources 配置错误', () => {
    it('sources 不是数组 → error（不炸）', () => {
        const home = makeModelHome({ snapshot: {}, sources: 'nope' as unknown as unknown[] });
        const sources = listSources(home, { env: {} });
        const issue = sources.find((s) => s.id === 'sources');
        expect(issue?.state).toBe('error');
        expect(issue?.issues[0]?.message).toContain('必须是数组');
    });

    it('缺 url 与 file / id 非法 / 重复 id → 各报一条错误，合法来源照常加载', () => {
        const home = makeModelHome({
            snapshot: {},
            sourceFiles: { 'ok.json': JSON.stringify({ ok: provider('ok') }) },
            sources: [
                { id: 'nothing' },
                { id: 'bad id!' },
                { id: 'ok', file: 'sources/ok.json' },
                { id: 'ok', file: 'sources/ok.json' },
            ],
        });
        const sources = listSources(home, { env: {} });
        const nothing = sources.find((s) => s.id === 'nothing')!;
        expect(nothing.state).toBe('error');
        expect(nothing.issues[0]?.message).toContain('缺少 url 或 file');
        expect(sources.find((s) => s.id === 'bad id!')?.state).toBe('error');
        const ok = sources.find((s) => s.id === 'ok')!;
        expect(ok.state).toBe('error');
        expect(ok.issues.some((issue) => issue.message.includes('重复'))).toBe(true);
        expect(ok.providerCount).toBe(1);
    });

    it('config 同 id 条目覆盖内置来源字段（models.dev 改 url / custom 禁用）', () => {
        const home = makeModelHome({
            snapshot: { acme: provider('acme') },
            custom: { goat: provider('goat') },
            sources: [
                { id: 'models.dev', url: 'https://mirror.example/models.json' },
                { id: 'custom', enabled: false },
            ],
        });
        const layer = layerOf(home);
        const modelsDev = layer.sources.find((s) => s.id === 'models.dev')!;
        expect(modelsDev.builtin).toBe(true);
        expect(modelsDev.url).toBe('https://mirror.example/models.json');
        expect(modelsDev.state).toBe('ok');
        expect(layer.sources.find((s) => s.id === 'custom')).toMatchObject({ enabled: false, state: 'disabled' });
        expect(layer.sourceOf['goat']).toBeUndefined();
    });
});

describe('bundled 兜底', () => {
    it('没有缓存文件时 models.dev 用包内快照（origin = bundled）', () => {
        const home = makeModelHome({});
        const sources = listSources(home, { env: {} });
        const modelsDev = sources.find((s) => s.id === 'models.dev')!;
        expect(modelsDev.state).toBe('ok');
        expect(modelsDev.origin).toBe('bundled');
        expect(modelsDev.providerCount).toBeGreaterThan(100);
    });
});

describe('来源里的 provider 摘要（配置页树形展示用）', () => {
    it('adopted / duplicate / invalid 三种状态都标在 provider 上', () => {
        const home = makeModelHome({
            snapshot: { acme: provider('acme') },
            custom: {
                acme: provider('acme'),
                good: provider('good', { name: 'Good' }),
                broken: { id: 'broken', api: 42, models: {} },
            },
        });
        const custom = layerOf(home).sources.find((s) => s.id === 'custom')!;
        expect(custom.providers).toHaveLength(3);
        expect(custom.providers[0]).toEqual({
            providerId: 'acme',
            name: 'acme',
            modelCount: 1,
            state: 'duplicate',
            issue: '来源 "custom" 的 provider "acme" 与默认 models.dev 同名，不采用',
        });
        expect(custom.providers[1]).toEqual({ providerId: 'good', name: 'Good', modelCount: 1, state: 'adopted' });
        expect(custom.providers[2]).toMatchObject({ providerId: 'broken', modelCount: 0, state: 'invalid' });
        expect(custom.providers[2]?.issue).toContain('字段类型错');
    });
});

describe('readSourceProvider', () => {
    it('读单个 provider 的原始 JSON；不存在 / 未启用 / 未知来源 ⇒ undefined', () => {
        const home = makeModelHome({
            snapshot: {},
            custom: { goat: provider('goat', { name: 'Goat' }), other: provider('other') },
            sourceFiles: { 'off.json': JSON.stringify({ hidden: provider('hidden') }) },
            sources: [{ id: 'off', file: 'sources/off.json', enabled: false }],
        });
        expect(readSourceProvider(home, 'custom', 'goat')).toMatchObject({ id: 'goat', name: 'Goat' });
        expect(readSourceProvider(home, 'custom', 'nope')).toBeUndefined();
        expect(readSourceProvider(home, 'off', 'hidden')).toBeUndefined();
        expect(readSourceProvider(home, 'ghost', 'goat')).toBeUndefined();
    });
});
