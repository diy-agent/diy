// request-digest.test.ts —— 「整请求摘要」（u9）的单元契约：
// 规范化不看键序、一份摘要盖住整个 body、比对能说清「纯追加 / 破在哪一条」。
import { describe, expect, it } from 'vitest';

import {
    canonicalJson,
    compareRequestBodyDigest,
    digestOfRequestBody,
    isPrefixBreakBlocked,
    judgeRequestBodyBreak,
    PrefixBreakBlockedError,
    withPreSendCheck,
} from '@diy-agent/agent';

function bodyOf(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
        model: 'gpt-x',
        stream: true,
        max_tokens: 8000,
        system: '你是助手',
        tools: [{ type: 'function', function: { name: 'bash', description: '跑命令' } }],
        messages: [
            { role: 'system', content: '你是助手' },
            { role: 'user', content: '你好' },
        ],
        ...overrides,
    });
}

describe('canonicalJson', () => {
    it('对象键按字典序排序（嵌套也排），数组保序', () => {
        expect(canonicalJson({ b: 1, a: { d: [3, { z: 2, y: 1 }], c: 0 } })).toBe(
            '{"a":{"c":0,"d":[3,{"y":1,"z":2}]},"b":1}',
        );
    });

    it('undefined 成员略掉（与 JSON.stringify 同口径）', () => {
        expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    });
});

describe('digestOfRequestBody：一份摘要盖住整个 wire body', () => {
    it('同一份请求体换键序 → 摘要逐字段相同', () => {
        const a = digestOfRequestBody(bodyOf());
        const reordered = JSON.stringify({
            messages: [
                { content: '你是助手', role: 'system' },
                { content: '你好', role: 'user' },
            ],
            tools: [{ function: { description: '跑命令', name: 'bash' }, type: 'function' }],
            system: '你是助手',
            max_tokens: 8000,
            stream: true,
            model: 'gpt-x',
        });
        const b = digestOfRequestBody(reordered);
        expect(a).toBeDefined();
        expect(b).toEqual(a);
    });

    it('顶层参数全部进 params（除 system / messages / tools），新字段自动被盖住', () => {
        const digest = digestOfRequestBody(bodyOf({ reasoning_effort: 'high' }));
        expect(digest?.params['model']).toBeDefined();
        expect(digest?.params['max_tokens']).toBeDefined();
        expect(digest?.params['stream']).toBeDefined();
        // 以前没人记得补的新字段：不用改代码就被记下
        expect(digest?.params['reasoning_effort']).toBeDefined();
        expect(digest?.params['system']).toBeUndefined();
        expect(digest?.params['messages']).toBeUndefined();
        expect(digest?.params['tools']).toBeUndefined();
    });

    it('system / tools / 每条消息各有一个哈希（messages 保序）', () => {
        const digest = digestOfRequestBody(bodyOf());
        expect(digest?.system).toBeDefined();
        expect(digest?.tools).toBeDefined();
        expect(digest?.messages).toHaveLength(2);
    });

    it('不是 JSON / 不是对象 → undefined（不猜）', () => {
        expect(digestOfRequestBody('not json')).toBeUndefined();
        expect(digestOfRequestBody('[1,2]')).toBeUndefined();
    });
});

describe('compareRequestBodyDigest：纯追加 / 破在哪', () => {
    it('messages 纯追加 + 其余不变 → append，并给出追加条数', () => {
        const prev = digestOfRequestBody(bodyOf())!;
        const cur = digestOfRequestBody(
            bodyOf({
                messages: [
                    { role: 'system', content: '你是助手' },
                    { role: 'user', content: '你好' },
                    { role: 'assistant', content: '在' },
                ],
            }),
        )!;
        const cmp = compareRequestBodyDigest(prev, cur);
        expect(cmp.state).toBe('append');
        expect(cmp.appended).toBe(1);
        expect(cmp.text).toBe('');
    });

    it('换了顶层参数 → broken，点名是哪个参数（如 max_tokens）', () => {
        const prev = digestOfRequestBody(bodyOf())!;
        const cur = digestOfRequestBody(bodyOf({ max_tokens: 16000 }))!;
        const cmp = compareRequestBodyDigest(prev, cur);
        expect(cmp.state).toBe('broken');
        expect(cmp.paramsChanged).toEqual(['max_tokens']);
        expect(cmp.text).toContain('params: max_tokens');
    });

    it('system 变了 → broken 且 systemChanged', () => {
        const prev = digestOfRequestBody(bodyOf())!;
        const cur = digestOfRequestBody(bodyOf({ system: '你是助手\n# chaos' }))!;
        const cmp = compareRequestBodyDigest(prev, cur);
        expect(cmp.state).toBe('broken');
        expect(cmp.systemChanged).toBe(true);
    });

    it('tools 变了 → broken 且 toolsChanged', () => {
        const prev = digestOfRequestBody(bodyOf())!;
        const cur = digestOfRequestBody(bodyOf({ tools: [{ type: 'function', function: { name: 'read' } }] }))!;
        const cmp = compareRequestBodyDigest(prev, cur);
        expect(cmp.state).toBe('broken');
        expect(cmp.toolsChanged).toBe(true);
    });

    it('中间某条消息被改写 → broken，指出第几条（不再只看长度）', () => {
        const prev = digestOfRequestBody(bodyOf())!;
        const cur = digestOfRequestBody(
            bodyOf({
                messages: [
                    { role: 'system', content: '你是助手' },
                    { role: 'user', content: '你好（改过）' },
                ],
            }),
        )!;
        const cmp = compareRequestBodyDigest(prev, cur);
        expect(cmp.state).toBe('broken');
        expect(cmp.diffAt).toBe(1);
        expect(cmp.text).toContain('#1 条消息变');
    });

    it('消息变短（压缩 / 换段）→ broken，不当成纯追加', () => {
        const prev = digestOfRequestBody(
            bodyOf({
                messages: [
                    { role: 'system', content: '你是助手' },
                    { role: 'user', content: '你好' },
                    { role: 'assistant', content: '在' },
                ],
            }),
        )!;
        const cur = digestOfRequestBody(bodyOf())!;
        const cmp = compareRequestBodyDigest(prev, cur);
        expect(cmp.state).toBe('broken');
        expect(cmp.appended).toBe(0);
        expect(cmp.text).toContain('缩了');
    });
});

describe('judgeRequestBodyBreak：纯追加 / 已知换段 / 意外破坏', () => {
    it('纯追加 → append（不算事）', () => {
        const prev = digestOfRequestBody(bodyOf())!;
        const cur = digestOfRequestBody(
            bodyOf({
                messages: [
                    { role: 'system', content: '你是助手' },
                    { role: 'user', content: '你好' },
                    { role: 'assistant', content: '在' },
                ],
            }),
        )!;
        const verdict = judgeRequestBodyBreak(compareRequestBodyDigest(prev, cur));
        expect(verdict.kind).toBe('append');
        expect(verdict.text).toBe('');
    });

    it('broken + 已登记的换段 → known-reset（带换段语义，不报 bug）', () => {
        const prev = digestOfRequestBody(bodyOf())!;
        const cur = digestOfRequestBody(bodyOf({ max_tokens: 16000 }))!;
        const verdict = judgeRequestBodyBreak(compareRequestBodyDigest(prev, cur), {
            resetsSincePrev: [{ kind: 'compact', detail: '自动压缩' }],
        });
        expect(verdict.kind).toBe('known-reset');
        expect(verdict.reason).toBe('compact · 自动压缩');
        expect(verdict.text).toContain('params: max_tokens');
    });

    it('broken + 没有换段记录 → unexpected（= 我们破坏缓存，真 bug）', () => {
        const prev = digestOfRequestBody(bodyOf())!;
        const cur = digestOfRequestBody(bodyOf({ reasoning_effort: 'high' }))!;
        const verdict = judgeRequestBodyBreak(compareRequestBodyDigest(prev, cur));
        expect(verdict.kind).toBe('unexpected');
        expect(verdict.text).toContain('params: reasoning_effort');
    });
});

describe('PrefixBreakBlockedError / withPreSendCheck（u10 发前预检的底座）', () => {
    it('能从包装过的 cause 链里认出预检阻断错误', () => {
        const verdict = { kind: 'unexpected' as const, text: 'system 变' };
        const wrapped = new Error('provider failed', { cause: new PrefixBreakBlockedError(verdict) });
        expect(isPrefixBreakBlocked(wrapped)).toBe(true);
        expect(isPrefixBreakBlocked(new Error('别的错'))).toBe(false);
    });

    it('check 拿到 init.body 原文；不抛时照常发', async () => {
        let seen = '';
        let calls = 0;
        const fakeNext = (async () => {
            calls += 1;
            return new Response('ok');
        }) as typeof globalThis.fetch;
        const fetchNow = withPreSendCheck(undefined, (input) => {
            seen = input.body;
        })(fakeNext);
        await fetchNow('https://x.test/v1/chat', { method: 'POST', body: '{"a":1}' });
        expect(seen).toBe('{"a":1}');
        expect(calls).toBe(1);
    });

    it('check 抛错 → 真 fetch 一次都不调（请求没发出去）', async () => {
        let calls = 0;
        const fakeNext = (async () => {
            calls += 1;
            return new Response('ok');
        }) as typeof globalThis.fetch;
        const fetchNow = withPreSendCheck(undefined, () => {
            throw new PrefixBreakBlockedError({ kind: 'unexpected', text: 'params: reasoning_effort' });
        })(fakeNext);
        await expect(fetchNow('https://x.test/v1/chat', { method: 'POST', body: '{}' })).rejects.toBeInstanceOf(
            PrefixBreakBlockedError,
        );
        expect(calls).toBe(0);
    });

    it('body 不是字符串（流式）→ 不拦（看不出就不猜）', async () => {
        let checks = 0;
        let calls = 0;
        const fakeNext = (async () => {
            calls += 1;
            return new Response('ok');
        }) as typeof globalThis.fetch;
        const fetchNow = withPreSendCheck(undefined, () => {
            checks += 1;
        })(fakeNext);
        await fetchNow('https://x.test/v1/chat', { method: 'POST', body: new ReadableStream() as unknown as BodyInit });
        expect(checks).toBe(0);
        expect(calls).toBe(1);
    });
});
