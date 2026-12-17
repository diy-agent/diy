// next-request.test.ts —— 「下一次请求」预估的归一 / diff（不碰网络，纯函数）。
//
// 钉三件事：
//   1. 基线（内容仓 OpenAI wire JSON）与预估（ModelMessage）归一后对得上：未变的消息不出假 diff；
//   2. 新增一条 vars 增量 user 消息 → 只报这一条 added + summary 带 `+1 条`；
//   3. system / tools 变了各报 changed + 细项（分节 / 工具名）。

import { describe, expect, it } from 'vitest';

import type { NextRequestEstimate } from '@diy-agent/entity-runtime';

import { contentFromEstimate, contentFromWireBody, diffNextContent } from '../server/next-request';

const wireBody = {
    model: 'm',
    system: 'tools:\n  files: x\nconventions: c\nhelp:\n  about: a\nvars:\n  task:\n    state: open\n',
    messages: [
        { role: 'user', content: '开始' },
        {
            role: 'assistant',
            content: null,
            tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'echo', arguments: '{"a":1}' } },
            ],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ],
    tools: [
        {
            type: 'function',
            function: {
                name: 'echo',
                description: 'echo 工具',
                parameters: { type: 'object', properties: {} },
            },
        },
    ],
};

function estimateOf(extra?: { deltaText?: string; system?: string; tools?: { name: string; description: string }[] }): NextRequestEstimate {
    const messages = [
        { role: 'user', content: '开始' },
        {
            role: 'assistant',
            content: [
                {
                    type: 'tool-call',
                    toolName: 'echo',
                    toolCallId: 'c1',
                    input: { a: 1 },
                },
            ],
        },
        {
            role: 'tool',
            content: [
                {
                    type: 'tool-result',
                    toolName: 'echo',
                    toolCallId: 'c1',
                    output: { type: 'text', value: 'ok' },
                },
            ],
        },
    ];
    if (extra?.deltaText !== undefined) messages.push({ role: 'user', content: extra.deltaText });
    return {
        at: '2026-12-17T00:00:00.000Z',
        modelKey: 'stub/m',
        running: false,
        system: extra?.system ?? wireBody.system,
        tools: extra?.tools ?? [{ name: 'echo', description: 'echo 工具' }],
        messages: messages as unknown as NextRequestEstimate['messages'],
        delta: null,
    };
}

describe('下次请求预估：归一与 diff', () => {
    it('基线 wire JSON 与预估 ModelMessage 归一后一致 → 消息未变、system 未变、工具未变', () => {
        const baseline = contentFromWireBody(wireBody, { at: '2026-12-17T00:00:00.000Z', modelKey: 'stub/m' });
        const next = contentFromEstimate(estimateOf());
        const delta = diffNextContent(baseline, next);
        expect(delta.items).toEqual([]);
        expect(delta.system).toBe('same');
        expect(delta.tools).toBe('same');
        expect(delta.countDelta).toBe(0);
        expect(delta.summary).toContain('消息未变');
    });

    it('新增 vars 增量 user 消息 → 只报那一行 added；summary 带 +1 条', () => {
        const baseline = contentFromWireBody(wireBody, { at: '2026-12-17T00:00:00.000Z' });
        const deltaText = 'vars:\n  task:\n    state: closed';
        const next = contentFromEstimate(estimateOf({ deltaText }));
        const delta = diffNextContent(baseline, next);
        expect(delta.countDelta).toBe(1);
        expect(delta.rewritten).toBe(false);
        expect(delta.items).toHaveLength(1);
        expect(delta.items[0]).toMatchObject({ change: 'added', role: 'user', index: 4 });
        expect(delta.summary).toContain('+1 条');
        expect(delta.summary).toContain('system 未变');
        expect(delta.summary).toContain('工具 未变');
    });

    it('system / 工具描述变了 → 各报 changed 并给细项', () => {
        const baseline = contentFromWireBody(wireBody, { at: '2026-12-17T00:00:00.000Z' });
        const next = contentFromEstimate(
            estimateOf({
                system: wireBody.system.replace('state: open', 'state: closed'),
                tools: [{ name: 'echo', description: 'echo 工具（新描述）' }],
            }),
        );
        const delta = diffNextContent(baseline, next);
        expect(delta.system).toBe('changed');
        expect(delta.systemItems?.some((item) => item.label === 'vars' && item.change === 'modified')).toBe(true);
        expect(delta.tools).toBe('changed');
        expect(delta.toolItems).toEqual([{ label: 'echo', change: 'modified', deltaBytes: expect.any(Number) }]);
    });
});
