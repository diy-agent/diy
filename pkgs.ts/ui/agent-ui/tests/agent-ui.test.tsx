// agent-ui.test.tsx —— React api 包：reducer（纯函数）+ Provider/AgentChat 的静态渲染（SSR）。
//
// 钉的判据（不经过 diy2）：
//   ① 事件归约是纯函数：item upsert / run.started / text.delta / run.finished / state / 未知事件；
//   ② <AgentProvider initialSnapshot><AgentChat/></AgentProvider> 能静态渲染出时间线与 composer；
//   ③ 槽位可接管 item 渲染；useAgent 在 Provider 外报错（说清怎么用）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { createMockClient } from '@diy-agent/agent-client';
import type { AgentEvent, AgentSnapshot } from '@diy-agent/agent-protocol';
import { AgentChat, AgentProvider, applyAgentEvent, emptyConversation, fromSnapshot, useAgent } from '@diy-agent/agent-ui';

const SNAPSHOT: AgentSnapshot = {
    threadId: 'demo',
    seq: 2,
    items: [
        {
            id: 'u-1',
            seq: 1,
            at: 1000,
            type: 'chat',
            author: { id: 'human:me', name: '我', role: 'human' },
            text: '在吗',
        },
        {
            id: 'b-1',
            seq: 2,
            at: 1001,
            type: 'chat',
            author: { id: 'demo', name: '演示助手', role: 'bot' },
            text: '我在',
        },
    ],
    running: false,
};

describe('reducer：AgentEvent → ConversationState', () => {
    it('item upsert（同 id 更新、不同 id 追加）；run.started/text.delta/run.finished', () => {
        let state = emptyConversation('demo');
        const events: AgentEvent[] = [
            { type: 'item', item: SNAPSHOT.items[0]! },
            { type: 'run.started', runId: 'r1', at: 1 },
            { type: 'text.delta', runId: 'r1', delta: '你' },
            { type: 'text.delta', runId: 'r1', delta: '好' },
        ];
        for (const event of events) state = applyAgentEvent(state, event);
        expect(state.items).toHaveLength(1);
        expect(state.running).toBe(true);
        expect(state.streaming).toBe('你好');

        // 同一 id 再发一次 = 更新（不重复追加）
        state = applyAgentEvent(state, { type: 'item', item: { ...SNAPSHOT.items[0]!, text: '在吗？' } });
        expect(state.items).toHaveLength(1);
        expect(state.items[0]!.text).toBe('在吗？');

        state = applyAgentEvent(state, { type: 'item', item: SNAPSHOT.items[1]! });
        state = applyAgentEvent(state, { type: 'run.finished', runId: 'r1', reason: 'done' });
        expect(state.items).toHaveLength(2);
        expect(state.running).toBe(false);
        expect(state.streaming).toBeUndefined();
    });

    it('state 事件更新共享状态；未知事件原样返回（向前兼容）', () => {
        let state = emptyConversation('demo');
        state = applyAgentEvent(state, { type: 'state', state: { city: 'NYC' } });
        expect(state.state).toEqual({ city: 'NYC' });
        const unknown = { type: 'future.event', x: 1 } as unknown as AgentEvent;
        expect(applyAgentEvent(state, unknown)).toBe(state);
    });

    it('fromSnapshot 带出 items / running / state', () => {
        const state = fromSnapshot({ ...SNAPSHOT, running: true, state: { city: 'NYC' } });
        expect(state.items).toHaveLength(2);
        expect(state.running).toBe(true);
        expect(state.state).toEqual({ city: 'NYC' });
    });
});

describe('AgentProvider + AgentChat（静态渲染）', () => {
    it('渲染出时间线条目（作者：文本）与 composer', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={SNAPSHOT}>
                <AgentChat />
            </AgentProvider>,
        );
        expect(html).toContain('agent-chat');
        expect(html).toContain('我：在吗');
        expect(html).toContain('演示助手：我在');
        expect(html).toContain('<form');
        expect(html).toContain('发送');
        expect(html).toContain('data-running="false"');
    });

    it('slots.item 接管单条渲染', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={SNAPSHOT}>
                <AgentChat slots={{ item: ({ item }) => <b>自定义:{item.id}</b> }} />
            </AgentProvider>,
        );
        expect(html).toContain('自定义:u-1');
        expect(html).toContain('自定义:b-1');
        expect(html).not.toContain('我：在吗');
    });

    it('useAgent 在 Provider 外使用会报错（说清怎么用）', () => {
        function Outside(): null {
            useAgent();
            return null;
        }
        expect(() => renderToStaticMarkup(<Outside />)).toThrow(/AgentProvider/);
    });
});
