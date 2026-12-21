import { describe, expect, it } from 'vitest';

import { InProcessVmRuntime } from '../src/in-process.js';
import { DEFAULT_LIMITS } from '../src/types.js';
import { formatApiHelp, makeGlobals, type ApiHelpItem } from '../src/globals.js';

const runtime = new InProcessVmRuntime(DEFAULT_LIMITS);

describe('makeGlobals', () => {
    it('键集合稳定（换引擎时不能变）', () => {
        const g = makeGlobals({ api: {} });
        expect(Object.keys(g).sort()).toEqual(
            [
                'JSON',
                'Date',
                'Math',
                'TextDecoder',
                'TextEncoder',
                'URL',
                'URLSearchParams',
                'api',
                'clone',
                'fetch',
                'now',
                'sleep',
            ].sort(),
        );
    });

    it('给了 apiHelp 才多一个键，且是函数（懒生成、返回渲染好的文本）', () => {
        const items: ApiHelpItem[] = [{ path: 'diy2.bots.list', desc: '列 bot', mode: 'unary', sig: '{}' }];
        const g = makeGlobals({ api: {}, apiHelp: items });
        expect(typeof g['apiHelp']).toBe('function');
        expect((g['apiHelp'] as () => string)()).toContain('bots.list({})');
    });

    it('sleep 受 signal 约束：abort 后 reject', async () => {
        const ac = new AbortController();
        const g = makeGlobals({ api: {}, signal: ac.signal });
        const sleep = g['sleep'] as (ms: number) => Promise<void>;
        const p = sleep(5_000);
        ac.abort();
        await expect(p).rejects.toThrow('aborted');
    });

    it('clone 防入参别名（模型改动不回流到调用方）', () => {
        const g = makeGlobals({ api: {} });
        const source = { a: { b: 1 } };
        const copy = (g['clone'] as <T>(v: T) => T)(source);
        copy.a.b = 2;
        expect(source.a.b).toBe(1);
    });

    it('端到端：模型代码里 api / sleep / apiHelp 都能直接用', async () => {
        const calls: string[] = [];
        const api = { bots: { list: async (): Promise<string[]> => ['a', 'b'] } };
        const g = makeGlobals({
            api: {
                bots: {
                    list: async (): Promise<string[]> => {
                        calls.push('bots.list');
                        return api.bots.list();
                    },
                },
            },
            apiHelp: [{ path: 'diy2.bots.list', desc: '列 bot', mode: 'unary', sig: '{}' }],
        });
        const r = await runtime.run(
            [
                'const help = apiHelp();',
                'const bots = await api.bots.list({});',
                'await sleep(1);',
                'return { listsBots: help.includes("bots.list({})"), bots };',
            ].join('\n'),
            { timeoutMs: 1000, globals: g },
        );
        expect(r.outcome).toBe('ok');
        expect(r.value).toEqual({ listsBots: true, bots: ['a', 'b'] });
        expect(calls).toEqual(['bots.list']);
    });

    it('模型拿不到 process / require（连 api 之外的口子都不给）', async () => {
        const r = await runtime.run('return [typeof process, typeof require, typeof globalThis.process];', {
            timeoutMs: 1000,
            globals: makeGlobals({ api: {} }),
        });
        expect(r.value).toEqual(['undefined', 'undefined', 'undefined']);
    });
});

describe('formatApiHelp', () => {
    const items: ApiHelpItem[] = [
        { path: 'bots.list', desc: '列 bot', mode: 'unary', sig: '{}' },
        { path: 'bots.update', mode: 'unary', sig: '{ id: string, name?: string }' },
        { path: 'info', desc: '实例信息', mode: 'unary', sig: '{}' },
    ];

    it('按域分组：域名只写一次，叶子带签名', () => {
        expect(formatApiHelp(items)).toBe('bots:\n  list({})  — 列 bot\n  update({ id: string, name?: string })\n  info({})  — 实例信息');
    });

    it('传域只渲那个域；传方法渲详情（含字段说明）', () => {
        expect(formatApiHelp(items, 'bots')).toBe('bots:\n  list({})  — 列 bot\n  update({ id: string, name?: string })');
        expect(
            formatApiHelp(
                [
                    {
                        path: 'chat.post',
                        desc: '以指定 bot 身份发一条',
                        mode: 'unary',
                        sig: '{ id: string, author: string }',
                        ret: 'any（无约束）',
                        params: [
                            { name: 'id', type: 'string', required: true, desc: '房间 id' },
                            { name: 'author', type: 'string', required: true, desc: '' },
                        ],
                    },
                ],
                'chat.post',
            ),
        ).toBe('chat.post({ id: string, author: string })\n  以指定 bot 身份发一条\n  参数:\n    id      string  房间 id\n    author  string\n  返回: any（无约束）');
    });

    it('选择器匹配不到时给出可用域，不静默返回空', () => {
        const text = formatApiHelp(items, 'nope');
        expect(text).toContain('没有 nope');
        expect(text).toContain('bots');
    });

    it('空清单给一句明确的话（不是空字符串）', () => {
        expect(formatApiHelp([])).toContain('没有挂任何 RPC');
    });
});
