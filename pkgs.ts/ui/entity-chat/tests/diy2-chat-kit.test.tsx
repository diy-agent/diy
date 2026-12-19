// diy2-chat-kit.test.tsx —— diy2 域渲染件接 AgentChatShadcn 槽位（批 18 / u56 阶段 1c）。
//
// 走完整链路：diy2 ConversationState →（agent-source）→ AgentSnapshot → AgentProvider →
// AgentChatShadcn + diy2ChatSlots；断言域字段（job / compact / args / chars）都画出来了。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { createMockClient } from '@diy-agent/agent-client';
import type { ConversationState, Item } from '@diy-agent/chat-core';
import { AgentProvider } from '@diy-agent/agent-ui';
import { AgentChatShadcn } from '@diy-agent/agent-ui-shadcn';

import { toAgentSnapshot } from '../src/agent-source';
import { diy2ChatSlots } from '../src/diy2-chat-kit';

const state: ConversationState = {
    items: [
        {
            id: 'i-1',
            seq: 1,
            at: 1000,
            turnId: 't-1',
            status: 'done',
            author: { id: 'human:me', name: '我', color: '#333', role: 'human' },
            type: 'chat',
            data: { text: '先看看目录' },
        },
        {
            id: 'r-1',
            seq: 2,
            at: 1001,
            turnId: 't-1',
            status: 'done',
            type: 'reasoning',
            data: { text: '先想想', chars: 1200 },
        },
        {
            id: 'tool-1',
            seq: 3,
            at: 1002,
            turnId: 't-1',
            status: 'done',
            type: 'tool',
            data: {
                name: 'bash',
                args: { command: 'pwd' },
                result: { stdout: '/tmp' },
                state: 'ok',
                durationMs: 12,
            },
        },
        {
            id: 'n-1',
            seq: 4,
            at: 1003,
            turnId: 't-1',
            status: 'done',
            type: 'notice',
            data: { text: '作业完成', kind: 'job-done', job: { run: 'r1', state: 'exited', exitCode: 0 } },
        },
        {
            id: 'n-2',
            seq: 5,
            at: 1004,
            turnId: 't-1',
            status: 'done',
            type: 'notice',
            data: {
                text: '压缩完了',
                kind: 'compact-result',
                compact: { kind: 'result', dropped: 2, before: { entries: 4, chars: 100 }, after: { entries: 2, chars: 50 } },
            },
        },
        {
            id: 'e-1',
            seq: 6,
            at: 1005,
            turnId: 't-1',
            status: 'failed',
            type: 'error',
            data: { message: '过载了，稍后再试' },
        },
    ],
    deliveries: [],
    asks: [],
    answered: [],
    seq: 6,
    running: false,
    speaking: [],
    turns: {},
    progress: {},
    retrying: {},
};

function render(): string {
    const snapshot = toAgentSnapshot(state, 'c1');
    return renderToStaticMarkup(
        <AgentProvider client={createMockClient()} threadId="c1" initialSnapshot={snapshot}>
            <AgentChatShadcn slots={diy2ChatSlots()} />
        </AgentProvider>,
    );
}

describe('diy2ChatSlots：diy2 域字段 → AgentChatShadcn 槽位', () => {
    it('chat / reasoning / tool / notice / error 都按 diy2 的字段画出来', () => {
        const html = render();
        expect(html).toContain('先看看目录');
        // 思考行：单行折叠（TraceLine：图标 + 正文开头），不再是一块「思考（N 字）」details
        expect(html).toContain('先想想');
        // 工具行：Trace 单行（bash + 目标 + 耗时）
        expect(html).toContain('bash');
        expect(html).toContain('pwd');
        expect(html).toContain('12ms');
        // job-done → JobCard（exited → 已结束）
        expect(html).toContain('已结束');
        // compact result → CompactResultCard（折叠条数）
        expect(html).toContain('折叠 2 条');
        // error → ErrorCard（正文）
        expect(html).toContain('过载了，稍后再试');
    });

    it('工具卡的 diy2 字段名（args / result / state）参与渲染：状态与耗时来自 data', () => {
        const html = render();
        expect(html).toContain('data-tool-status="ok"');
        expect(html).toContain('12ms');
        expect(html).toContain('折叠 2 条');
    });

    it('ask 槽位：传 chatId 才接 diy2 AskCard（不传则回退共享简化卡）', () => {
        expect(diy2ChatSlots().ask).toBeUndefined();
        expect(diy2ChatSlots({ chatId: 'c1' }).ask).toBeTypeOf('function');
    });

    it('turnFooter 槽：从 snapshot.state.turns 渲染结算行（完成 · 耗时 · tokens · cost · 步数）', () => {
        const snapshot = toAgentSnapshot(
            {
                ...state,
                turns: {
                    't-1\u0000bot-id': {
                        startedAt: 1000,
                        endedAt: 5000,
                        reason: { type: 'completed' },
                        usage: { inputTokens: 3000, outputTokens: 500 },
                        cost: 0.0032,
                        toolCalls: 2,
                    },
                },
                items: [
                    {
                        id: 'b-1',
                        seq: 1,
                        at: 1000,
                        turnId: 't-1',
                        status: 'done',
                        author: { id: 'bot-id', name: 'bot', color: '#111', role: 'bot' },
                        type: 'chat',
                        data: { text: '回复' },
                    },
                ],
            },
            'c1',
        );
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="c1" initialSnapshot={snapshot}>
                <AgentChatShadcn grouping="turns" slots={diy2ChatSlots()} />
            </AgentProvider>,
        );
        expect(html).toContain('data-turn-footer');
        expect(html).toContain('完成');
        expect(html).toContain('4.0s');
        expect(html).toContain('3.5k tokens');
        expect(html).toContain('$0.0032');
        expect(html).toContain('2 步');
    });
});
