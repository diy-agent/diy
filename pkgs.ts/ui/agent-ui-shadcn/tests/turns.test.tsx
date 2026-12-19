// turns.test.tsx —— AgentChatShadcn 按轮分组渲染（grouping='turns'，批 18 / u56 阶段 1d）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { createMockClient } from '@diy-agent/agent-client';
import type { AgentSnapshot } from '@diy-agent/agent-protocol';
import { AgentProvider } from '@diy-agent/agent-ui';
import { AgentChatShadcn } from '@diy-agent/agent-ui-shadcn';

const bot = { id: 'bot', name: '助手', role: 'bot' as const };
const human = { id: 'human:me', name: '我', role: 'human' as const };

const SNAPSHOT: AgentSnapshot = {
    threadId: 'c1',
    seq: 5,
    items: [
        {
            id: 'u1',
            seq: 1,
            at: 1000,
            type: 'chat',
            author: human,
            text: '看看目录',
            data: { turnId: 't1' },
        },
        {
            id: 'r1',
            seq: 2,
            at: 1001,
            type: 'reasoning',
            author: bot,
            status: 'done',
            text: '先想想',
            data: { turnId: 't1' },
        },
        {
            id: 'tool1',
            seq: 3,
            at: 1002,
            type: 'tool',
            author: bot,
            status: 'done',
            data: { turnId: 't1', name: 'bash', input: { command: 'pwd' }, output: '/tmp' },
        },
        {
            id: 'b1',
            seq: 4,
            at: 1003,
            type: 'chat',
            author: bot,
            text: '当前目录是 /tmp',
            data: { turnId: 't1' },
        },
    ],
    running: false,
};

function render(grouping?: 'flat' | 'turns'): string {
    return renderToStaticMarkup(
        <AgentProvider client={createMockClient()} threadId="c1" initialSnapshot={SNAPSHOT}>
            <AgentChatShadcn {...(grouping === undefined ? {} : { grouping })} />
        </AgentProvider>,
    );
}

describe('AgentChatShadcn grouping=turns', () => {
    it('同一轮的条目归一条 assistant：过程组（思考/工具）折叠，文本直接露出', () => {
        const html = render('turns');
        expect(html).toContain('data-grouping="turns"');
        expect(html).toContain('agent-process-group');
        expect(html).toContain('执行了 1 步 · 思考 1 段');
        expect(html).toContain('agent-turn-text');
        expect(html).toContain('当前目录是 /tmp');
        // 过程组只出现一次（思考 + 工具合进同一组）
        expect(html.match(/agent-process-group/g)?.length).toBe(1);
        expect(html).toContain('data-turn-id="t1"');
        // 用户消息仍是气泡
        expect(html).toContain('看看目录');
        expect(html).toContain('data-role="user"');
    });

    it('turnFooter 槽：turns 模式每条轮次尾部渲染结算行', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="c1" initialSnapshot={SNAPSHOT}>
                <AgentChatShadcn
                    grouping="turns"
                    slots={{ turnFooter: ({ entry }) => <span data-turn-footer>{`结算:${entry.turnId}`}</span> }}
                />
            </AgentProvider>,
        );
        expect(html).toContain('agent-turn-footer');
        expect(html).toContain('结算:t1');
    });

    it('缺省（flat）仍是逐 item 平铺：没有过程组', () => {
        const html = render();
        expect(html).toContain('data-grouping="flat"');
        expect(html).not.toContain('agent-process-group');
        expect(html).not.toContain('agent-chat-turn');
    });
});
