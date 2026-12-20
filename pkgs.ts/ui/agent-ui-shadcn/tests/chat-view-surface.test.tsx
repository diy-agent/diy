// chat-view-surface.test.tsx —— 提取后的共享聊天渲染（批 19 / u64）：
//   · agentSnapshotToTimeline：AgentSnapshot/AgentItem → TimelineEntry[]（demo 数据适配）
//   · ChatViewSurface：用同一棵渲染树画 entries + composer（域组件经 ChatViewPorts 注入）
//   · AgentChatWorkspace 的 chat 槽位：共享面 / demo 用 chat-view 替掉简化版 AgentChatShadcn

import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { AgentSnapshot } from '@diy-agent/agent-protocol';
import {
    AgentChatWorkspace,
    ChatViewProvider,
    ChatViewSurface,
    LiveStatusLine as SharedLiveStatusLine,
    agentSnapshotToTimeline,
    type ChatComposerAttachments,
    type ChatViewPorts,
} from '@diy-agent/agent-ui-shadcn';

const SNAPSHOT: AgentSnapshot = {
    threadId: 'demo',
    seq: 5,
    running: false,
    items: [
        { id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human:me', name: '我', role: 'human' }, text: '现在几点' },
        {
            id: 'reasoning-1',
            seq: 2,
            at: 1001,
            type: 'reasoning',
            status: 'done',
            text: '先看时钟',
            author: { id: 'demo-bot', name: '演示助手', role: 'bot' },
        },
        {
            id: 'tool-1',
            seq: 3,
            at: 1002,
            type: 'tool',
            status: 'done',
            data: { name: 'now', input: {}, output: { now: '2026-12-19T00:00:00Z' } },
        },
        {
            id: 'b-1',
            seq: 4,
            at: 1003,
            type: 'chat',
            author: { id: 'demo-bot', name: '演示助手', role: 'bot' },
            text: '现在是 2026-12-19',
        },
        { id: 'notice-1', seq: 5, at: 1004, type: 'notice', text: '已完成', data: { kind: 'done' } },
    ],
};

const ATTACHMENTS: ChatComposerAttachments = {
    items: [],
    supported: false,
    busy: false,
    error: undefined,
    addFiles: () => {},
    remove: () => {},
    clear: () => {},
    refs: undefined,
    warn: () => {},
};

function render(node: ReactNode, ports: ChatViewPorts = {}): string {
    return renderToStaticMarkup(<ChatViewProvider ports={ports}>{node}</ChatViewProvider>);
}

describe('agentSnapshotToTimeline（AgentSnapshot → TimelineEntry[]）', () => {
    it('人消息 / 同轮 bot 条目并成一条 assistant（过程 + 正文）/ notice 独立成条', () => {
        const entries = agentSnapshotToTimeline(SNAPSHOT);
        expect(entries.map((entry) => entry.kind)).toEqual(['user', 'assistant', 'notice']);
        const assistant = entries[1]!;
        expect(assistant.author?.name).toBe('演示助手');
        expect(assistant.parts.map((part) => part.kind)).toEqual(['reasoning', 'tool', 'text']);
        const tool = assistant.parts[1]!;
        expect(tool.kind === 'tool' && tool.name === 'now' && tool.state === 'ok').toBe(true);
    });

    it('step 条目的 stepInfo 汇总成轮次结算（turn.usage / steps / toolCalls）', () => {
        const entries = agentSnapshotToTimeline({
            items: [
                { id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human', name: '我', role: 'human' }, text: '几点了' },
                { id: 'reason-1', seq: 2, at: 2000, type: 'reasoning', status: 'done', text: '看时钟' },
                { id: 'tool-1', seq: 3, at: 2000, type: 'tool', status: 'done', data: { name: 'now', output: '19:00' } },
                {
                    id: 'step-0',
                    seq: 4,
                    at: 4000,
                    type: 'step',
                    status: 'done',
                    data: {
                        stepInfo: {
                            step: 0,
                            status: 'ok',
                            finishReason: 'stop',
                            durationMs: 3000,
                            usage: { inputTokens: 100, outputTokens: 20 },
                        },
                    },
                },
                { id: 'b-1', seq: 5, at: 4000, type: 'chat', author: { id: 'demo-bot', name: '演示助手', role: 'bot' }, text: '19:00' },
            ],
        });
        const assistant = entries.find((entry) => entry.kind === 'assistant')!;
        expect(assistant.parts.map((part) => part.kind)).toEqual(['reasoning', 'tool', 'text']);
        expect(assistant.turn?.startedAt).toBe(1000);
        expect(assistant.turn?.endedAt).toBe(4000);
        expect(assistant.turn?.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
        expect(assistant.turn?.reason?.steps).toBe(1);
        expect(assistant.turn?.toolCalls).toBe(1);
    });

    it('运行中补末尾 typing 条目（LiveStatusLine 宿主），带实时用量 / 金额', () => {
        const entries = agentSnapshotToTimeline(
            {
                running: true,
                items: [
                    { id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human', name: '我', role: 'human' }, text: '几点了' },
                    { id: 'b-1', seq: 2, at: 1500, type: 'chat', author: { id: 'demo-bot', name: '演示助手', role: 'bot' }, text: '正在看' },
                ],
            },
            { startedAt: 1000, usage: { inputTokens: 900, outputTokens: 300 }, cost: 0.011, modelKey: 'demo@x/y' },
        );
        const last = entries.at(-1)!;
        expect(last.kind).toBe('typing');
        expect(last.author?.id).toBe('demo-bot');
        expect(last.at).toBe(1000);
        expect(last.turn?.startedAt).toBe(1000);
        expect(last.turn?.usage).toEqual({ inputTokens: 900, outputTokens: 300 });
        expect(last.turn?.cost).toBe(0.011);
        expect(last.turn?.modelKey).toBe('demo@x/y');
        // 不运行时没有 typing 条目
        const done = agentSnapshotToTimeline({ running: false, items: entries.at(-1) === undefined ? [] : [{ id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human', name: '我', role: 'human' }, text: 'x' }] });
        expect(done.some((entry) => entry.kind === 'typing')).toBe(false);
    });

    it('ask 条目转成 chat-core AskRequest（askId + at）', () => {
        const entries = agentSnapshotToTimeline({
            items: [
                { id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human', name: '我', role: 'human' }, text: '问' },
                {
                    id: 'ask-a1',
                    seq: 2,
                    at: 1001,
                    type: 'ask',
                    status: 'done',
                    data: { ask: { id: 'a1', questions: [{ id: 'q1', question: '选哪个', kind: 'text' }] }, answer: { q1: 'A' } },
                },
            ],
        });
        const ask = entries[1]!.parts.find((part) => part.kind === 'ask');
        expect(ask !== undefined && ask.kind === 'ask' && ask.request.askId === 'a1' && ask.request.at === 1001).toBe(true);
    });

    it('流式文本（streaming）并入本轮 assistant 正文并标 streaming；chat-view 末尾画光标', () => {
        const entries = agentSnapshotToTimeline(
            {
                running: true,
                streaming: '正在回',
                items: [
                    { id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human', name: '我', role: 'human' }, text: '你好' },
                ],
            },
            { startedAt: 1000, author: { id: 'demo-bot', name: '演示助手', color: '#000', role: 'bot' } },
        );
        const assistant = entries.find((entry) => entry.kind === 'assistant');
        expect(assistant?.streaming).toBe(true);
        expect(assistant?.parts.some((part) => part.kind === 'text' && part.text === '正在回')).toBe(true);
        const html = render(
            <ChatViewSurface
                chatId="demo"
                entries={entries}
                composer={{
                    draft: { text: '', setText: () => {}, clearIfMatches: () => {} },
                    skills: [],
                    mentionCandidates: [],
                    attachments: ATTACHMENTS,
                    placeholder: '问点什么…',
                    send: async () => {},
                    cancel: () => {},
                }}
            />,
        );
        expect(html).toContain('正在回');
        expect(html).toContain('agent-streaming-cursor');
    });

    it('错误条目：没提供 ErrorCard 端口时用共享错误卡（人话 + 机器码/归因），不是只剩一行文本', () => {
        const entries = agentSnapshotToTimeline({
            running: false,
            items: [
                {
                    id: 'error-1',
                    seq: 1,
                    at: 1000,
                    type: 'error',
                    status: 'failed',
                    text: '模型挂了',
                    data: { facts: { code: 'provider/500', origin: 'provider', retryable: true } },
                },
            ],
        });
        expect(entries[0]?.kind).toBe('error');
        const html = render(
            <ChatViewSurface
                chatId="demo"
                entries={entries}
                composer={{
                    draft: { text: '', setText: () => {}, clearIfMatches: () => {} },
                    skills: [],
                    mentionCandidates: [],
                    attachments: ATTACHMENTS,
                    placeholder: '问点什么…',
                    send: async () => {},
                    cancel: () => {},
                }}
            />,
        );
        expect(html).toContain('data-error-card="card"');
        expect(html).toContain('模型挂了');
        expect(html).toContain('provider/500');
        expect(html).toContain('上游');
    });
});

describe('ChatViewSurface（同一棵渲染树）', () => {
    it('画 entries（用户 / 过程组 / 回复 / 通知）+ composer 占位 + 端口注入', () => {
        const html = render(
            <ChatViewSurface
                chatId="demo"
                entries={agentSnapshotToTimeline(SNAPSHOT)}
                composer={{
                    draft: { text: '', setText: () => {}, clearIfMatches: () => {} },
                    skills: [],
                    mentionCandidates: [],
                    attachments: ATTACHMENTS,
                    placeholder: '问点什么…',
                    send: async () => {},
                    cancel: () => {},
                }}
            />,
            { Markdown: ({ text }) => <span data-port-md>{text}</span> },
        );
        expect(html).toContain('现在几点');
        expect(html).toContain('执行了 1 步');
        expect(html).toContain('思考 1 段');
        expect(html).toContain('data-port-md');
        expect(html).toContain('现在是 2026-12-19');
        expect(html).toContain('已完成');
        expect(html).toContain('问点什么…');
    });

    it('运行中状态行（LiveStatusLine）：第 N 步 · 模型响应 运行中 + 已用 · tokens · $', () => {
        const entries = agentSnapshotToTimeline(
            {
                running: true,
                items: [
                    { id: 'u-1', seq: 1, at: 1000, type: 'chat', author: { id: 'human', name: '我', role: 'human' }, text: '你好' },
                    { id: 'b-1', seq: 2, at: 1500, type: 'chat', author: { id: 'demo-bot', name: '演示助手', role: 'bot' }, text: '在' },
                ],
            },
            { startedAt: 1000, usage: { inputTokens: 900, outputTokens: 300 }, cost: 0.011 },
        );
        const html = render(
            <ChatViewSurface
                chatId="demo"
                entries={entries}
                composer={{
                    draft: { text: '', setText: () => {}, clearIfMatches: () => {} },
                    skills: [],
                    mentionCandidates: [],
                    attachments: ATTACHMENTS,
                    placeholder: '问点什么…',
                    send: async () => {},
                    cancel: () => {},
                }}
            />,
            {
                LiveStatusLine: ({ entry, name }) => (
                    <SharedLiveStatusLine
                        entry={entry}
                        {...(name === undefined ? {} : { name })}
                        progress={{ awaiting: 'model-stream', step: 3, idleMs: 0, alive: true, stage: 'quiet', at: Date.now() }}
                    />
                ),
            },
        );
        expect(html).toContain('data-live-status');
        expect(html).toContain('第 3 步 · 模型响应 运行中 · 有进展');
        expect(html).toContain('已用');
        expect(html).toContain('1.2k tokens');
        expect(html).toContain('$0.011');
    });

    it('执行视图（content 替换消息区）仍保留 composer', () => {
        const html = render(
            <ChatViewSurface
                chatId="demo"
                entries={[]}
                content={<div data-trace-content>账本</div>}
                composer={{
                    draft: { text: '', setText: () => {}, clearIfMatches: () => {} },
                    skills: [],
                    mentionCandidates: [],
                    attachments: ATTACHMENTS,
                    placeholder: '占位',
                    send: async () => {},
                    cancel: () => {},
                }}
            />,
        );
        expect(html).toContain('data-trace-content');
        expect(html).not.toContain('还没有消息');
        expect(html).toContain('占位');
    });
});

describe('AgentChatWorkspace 的 chat 槽位', () => {
    it('传 chat 时用调用方的 chat-view，不再走 AgentChatShadcn', () => {
        const html = renderToStaticMarkup(
            <AgentChatWorkspace chat={<div data-custom-chat>共享渲染</div>} side={[{ id: 's', title: '技能', content: 'x' }]} />,
        );
        expect(html).toContain('data-custom-chat');
        expect(html).not.toContain('agent-chat-shadcn');
        expect(html).toContain('data-workspace-side');
        // u65：chat 槽位容器必须是 flex（否则 ChatViewSurface 的 flex-1 失效，长历史把输入框挤出窗口）
        expect(html).toContain('flex min-h-0 flex-1 flex-col overflow-hidden');
    });
});
