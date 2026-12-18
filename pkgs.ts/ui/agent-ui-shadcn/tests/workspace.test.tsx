// workspace.test.tsx —— 整页聊天工作区（AgentChatWorkspace）的可配置拼装（批 18 / u56）。

import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { createMockClient } from '@diy-agent/agent-client';
import type { AgentSnapshot } from '@diy-agent/agent-protocol';
import { AgentProvider } from '@diy-agent/agent-ui';
import { AgentChatWorkspace } from '@diy-agent/agent-ui-shadcn';

const SNAPSHOT: AgentSnapshot = {
    threadId: 'demo',
    seq: 2,
    items: [
        { id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human:me', name: '我', role: 'human' }, text: '在吗' },
        { id: 'b-1', seq: 2, at: 1001, type: 'chat', author: { id: 'demo', name: '演示助手', role: 'bot' }, text: '我在' },
    ],
    running: false,
};

function render(node: ReactNode): string {
    return renderToStaticMarkup(
        <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={SNAPSHOT}>
            {node}
        </AgentProvider>,
    );
}

describe('AgentChatWorkspace（可配置整页聊天）', () => {
    it('最小配置：只有消息区 + composer（无顶栏 / 状态条 / 侧栏）', () => {
        const html = render(<AgentChatWorkspace />);
        expect(html).toContain('agent-chat-shadcn');
        expect(html).toContain('在吗');
        expect(html).toContain('我在');
        expect(html).not.toContain('data-workspace-header');
        expect(html).not.toContain('data-workspace-status');
        expect(html).not.toContain('data-workspace-side');
    });

    it('配置项：顶栏 / 输入框上方块 / 状态条 / 侧栏面板都按传入渲染', () => {
        const html = render(
            <AgentChatWorkspace
                header={<span data-header>房间名</span>}
                composerAbove={<div data-above>运行中</div>}
                composerExtras={<span data-extras>模型 chip</span>}
                status={<span data-status>排队 1 条</span>}
                side={[
                    { id: 'skills', title: '技能', content: <span data-panel>技能列表</span> },
                    { id: 'trace', title: '执行步骤明细', content: <span data-panel-trace>明细</span> },
                ]}
            />,
        );
        expect(html).toContain('data-workspace-header');
        expect(html).toContain('data-header');
        expect(html).toContain('data-above');
        expect(html).toContain('data-extras');
        expect(html).toContain('data-workspace-status');
        expect(html).toContain('data-status');
        expect(html).toContain('data-workspace-side');
        expect(html).toContain('技能列表');
        expect(html).toContain('执行步骤明细');
        expect(html).toContain('data-panel-trace');
    });

    it('侧栏为空数组时不画侧栏（与不传一致）', () => {
        const html = render(<AgentChatWorkspace side={[]} />);
        expect(html).not.toContain('data-workspace-side');
    });
});
