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

const VIEWS = [
    { id: 'chat', label: '对话' },
    { id: 'trace', label: '执行', content: <span data-trace-ledger>执行账本</span> },
];

describe('AgentChatWorkspace views（视图维度，阶段 1e）', () => {
    it('不传 views：没有 tab 行，消息区正常（现状不变）', () => {
        const html = render(<AgentChatWorkspace />);
        expect(html).not.toContain('data-workspace-views');
        expect(html).toContain('在吗');
    });

    it('views：tab 文案都在；缺省激活第一个（无 content = 消息区）', () => {
        const html = render(<AgentChatWorkspace views={VIEWS} />);
        expect(html).toContain('data-workspace-views');
        expect(html).toContain('data-view-id="chat"');
        expect(html).toContain('data-view-id="trace"');
        expect(html).toContain('对话');
        expect(html).toContain('执行');
        expect(html).toMatch(/data-view-id="chat"[^>]*data-active="true"/);
        expect(html).toContain('在吗');
        expect(html).not.toContain('执行账本');
    });

    it('受控 activeView=trace：渲染 trace 的 content，tab 激活态跟着变', () => {
        const html = render(<AgentChatWorkspace views={VIEWS} activeView="trace" />);
        expect(html).toContain('执行账本');
        expect(html).toContain('data-workspace-view="trace"');
        expect(html).toMatch(/data-view-id="trace"[^>]*data-active="true"/);
        expect(html).not.toContain('在吗');
    });
});
