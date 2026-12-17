// agent-chat.test.tsx —— shadcn 皮肤：AgentProvider + AgentChatShadcn 的静态渲染（不经过 diy2）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { createMockClient } from '@diy-agent/agent-client';
import type { AgentSnapshot } from '@diy-agent/agent-protocol';
import { AgentProvider } from '@diy-agent/agent-ui';
import { AgentChatShadcn } from '@diy-agent/agent-ui-shadcn';

const SNAPSHOT: AgentSnapshot = {
    threadId: 'demo',
    seq: 2,
    items: [
        { id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human:me', name: '我', role: 'human' }, text: '在吗' },
        { id: 'b-1', seq: 2, at: 1001, type: 'chat', author: { id: 'demo', name: '演示助手', role: 'bot' }, text: '我在' },
    ],
    running: false,
};

describe('AgentChatShadcn（shadcn 皮肤）', () => {
    it('渲染人类 / bot 气泡与 composer（发送按钮）', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={SNAPSHOT}>
                <AgentChatShadcn />
            </AgentProvider>,
        );
        expect(html).toContain('agent-chat-shadcn');
        expect(html).toContain('我');
        expect(html).toContain('在吗');
        expect(html).toContain('演示助手');
        expect(html).toContain('我在');
        expect(html).toContain('data-role="human"');
        expect(html).toContain('data-role="bot"');
        expect(html).toContain('发送');
        expect(html).toContain('aria-label="消息"');
    });
});
