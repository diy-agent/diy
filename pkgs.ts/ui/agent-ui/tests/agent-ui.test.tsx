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
import {
    AgentChat,
    AgentProvider,
    displayItemsWithStreaming,
    applyAgentEvent,
    applyLocalAskAnswer,
    clearFenceRenderers,
    emptyConversation,
    fromSnapshot,
    normalizeFences,
    registerFenceRenderer,
    splitFences,
    stepsOf,
    useAgent,
} from '@diy-agent/agent-ui';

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

    it('run.failed 补一条 error 条目（同 id 幂等：runtime 已经发 item 时不重复）', () => {
        let state = emptyConversation('demo');
        state = applyAgentEvent(state, { type: 'run.started', runId: 'r1', at: 1 });
        state = applyAgentEvent(state, { type: 'text.delta', runId: 'r1', delta: '半句' });
        state = applyAgentEvent(state, { type: 'run.failed', runId: 'r1', message: '模型挂了' });
        const error = state.items.find((item) => item.id === 'error-r1');
        expect(error?.type).toBe('error');
        expect(error?.status).toBe('failed');
        expect(error?.text).toBe('模型挂了');
        expect(state.running).toBe(false);
        expect(state.streaming).toBeUndefined();

        // runtime 先发 error 条目再发 run.failed：同 id 不重复
        let withItem = emptyConversation('demo');
        withItem = applyAgentEvent(withItem, {
            type: 'item',
            item: { id: 'error-r2', at: 2, type: 'error', status: 'failed', text: '模型挂了' },
        });
        withItem = applyAgentEvent(withItem, { type: 'run.failed', runId: 'r2', message: '模型挂了' });
        expect(withItem.items.filter((item) => item.id === 'error-r2')).toHaveLength(1);
    });

    it('displayItemsWithStreaming：运行中把 streaming 合一条 streaming chat 条目（落定 / 未运行不合成）', () => {
        const items: AgentSnapshot['items'] = [SNAPSHOT.items[0]!, SNAPSHOT.items[1]!];
        const live = displayItemsWithStreaming(items, true, '正在想');
        expect(live).toHaveLength(3);
        const last = live[2]!;
        expect(last.type).toBe('chat');
        expect(last.status).toBe('streaming');
        expect(last.text).toBe('正在想');
        expect(last.author?.id).toBe('demo');
        expect(displayItemsWithStreaming(items, true, undefined)).toBe(items);
        expect(displayItemsWithStreaming(items, false, 'x')).toBe(items);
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

    it('错误条目默认渲染 role=alert；streaming 条目带光标', () => {
        const html = renderToStaticMarkup(
            <AgentProvider
                client={createMockClient()}
                threadId="demo"
                initialSnapshot={{
                    threadId: 'demo',
                    seq: 4,
                    running: true,
                    items: [
                        SNAPSHOT.items[0]!,
                        { id: 'b-2', seq: 3, at: 1002, type: 'chat', status: 'streaming', author: { id: 'demo', name: '演示助手', role: 'bot' }, text: '正在说' },
                        { id: 'error-r1', seq: 4, at: 1003, type: 'error', status: 'failed', text: '模型挂了' },
                    ],
                }}
            >
                <AgentChat />
            </AgentProvider>,
        );
        expect(html).toContain('role="alert"');
        expect(html).toContain('模型挂了');
        expect(html).toContain('data-streaming="true"');
        expect(html).toContain('agent-streaming-cursor');
    });

    it('useAgent 在 Provider 外使用会报错（说清怎么用）', () => {
        function Outside(): null {
            useAgent();
            return null;
        }
        expect(() => renderToStaticMarkup(<Outside />)).toThrow(/AgentProvider/);
    });
});

describe('reducer：reasoning / tool / ask / notice 归约', () => {
    it('reasoning.delta 累积成 reasoning 条目，run.finished 后落定 done', () => {
        let state = emptyConversation('demo');
        state = applyAgentEvent(state, { type: 'run.started', runId: 'r1', at: 1 });
        state = applyAgentEvent(state, { type: 'reasoning.delta', runId: 'r1', delta: '先' });
        state = applyAgentEvent(state, { type: 'reasoning.delta', runId: 'r1', delta: '想想' });
        const item = state.items.find((entry) => entry.id === 'reasoning-r1');
        expect(item?.type).toBe('reasoning');
        expect(item?.text).toBe('先想想');
        expect(item?.status).toBe('streaming');
        state = applyAgentEvent(state, { type: 'run.finished', runId: 'r1', reason: 'done' });
        expect(state.items.find((entry) => entry.id === 'reasoning-r1')?.status).toBe('done');
    });

    it('tool.call / tool.result 配对：同一条 tool-<callId> 从 running → done / error', () => {
        let state = emptyConversation('demo');
        state = applyAgentEvent(state, {
            type: 'tool.call',
            runId: 'r1',
            callId: 'c1',
            name: 'lookup',
            input: { q: 'x' },
        });
        const running = state.items.find((entry) => entry.id === 'tool-c1');
        expect(running?.type).toBe('tool');
        expect(running?.status).toBe('streaming');
        expect(running?.data).toMatchObject({ callId: 'c1', name: 'lookup', input: { q: 'x' } });

        state = applyAgentEvent(state, { type: 'tool.result', runId: 'r1', callId: 'c1', output: { value: 42 } });
        const done = state.items.filter((entry) => entry.id === 'tool-c1');
        expect(done).toHaveLength(1);
        expect(done[0]!.status).toBe('done');
        expect(done[0]!.data).toMatchObject({ output: { value: 42 } });

        state = applyAgentEvent(state, { type: 'tool.call', runId: 'r1', callId: 'c2', name: 'boom', input: {} });
        state = applyAgentEvent(state, {
            type: 'tool.result',
            runId: 'r1',
            callId: 'c2',
            output: 'err',
            isError: true,
        });
        expect(state.items.find((entry) => entry.id === 'tool-c2')?.status).toBe('failed');
        expect(state.items.find((entry) => entry.id === 'tool-c2')?.data).toMatchObject({ isError: true });

        // 没有对应 call 的结果也建条目（不吞）
        state = applyAgentEvent(state, { type: 'tool.result', runId: 'r1', callId: 'c3', output: 'x' });
        expect(state.items.find((entry) => entry.id === 'tool-c3')?.type).toBe('tool');
    });

    it('ask 事件：进 items（type=ask, status=pending）+ asks；applyLocalAskAnswer 后移除并标 done', () => {
        const ask = {
            id: 'a1',
            questions: [
                { id: 'q1', question: '选哪个？', kind: 'choice' as const, options: [{ value: 'x', label: 'X' }] },
            ],
        };
        let state = applyAgentEvent(emptyConversation('demo'), { type: 'ask', runId: 'r1', ask });
        const item = state.items.find((entry) => entry.id === 'ask-a1');
        expect(item?.type).toBe('ask');
        expect(item?.status).toBe('pending');
        expect(item?.data?.['ask']).toEqual(ask);
        expect(state.asks).toEqual([ask]);

        state = applyLocalAskAnswer(state, 'a1', { q1: 'x' });
        expect(state.asks).toEqual([]);
        expect(state.items.find((entry) => entry.id === 'ask-a1')?.status).toBe('done');
        expect(state.items.find((entry) => entry.id === 'ask-a1')?.data?.['answer']).toEqual({ q1: 'x' });
    });

    it('notice 事件变一条 notice 条目；seq 递增不撞（item 自带 seq 不重复发）', () => {
        let state = emptyConversation('demo');
        state = applyAgentEvent(state, { type: 'item', item: { ...SNAPSHOT.items[0]!, seq: 5 } });
        expect(state.seq).toBe(5);
        state = applyAgentEvent(state, { type: 'notice', kind: 'job-done', text: '后台任务完成' });
        const notice = state.items.find((entry) => entry.type === 'notice');
        expect(notice?.text).toBe('后台任务完成');
        expect(notice?.seq).toBe(6);
        expect(notice?.data).toEqual({ kind: 'job-done' });
    });

    it('fromSnapshot 带出 asks（刷新后待答提问恢复）', () => {
        const ask = { id: 'a1', questions: [] };
        const state = fromSnapshot({ ...SNAPSHOT, asks: [ask] });
        expect(state.asks).toEqual([ask]);
        expect(state.seq).toBe(SNAPSHOT.seq);
    });
});

const MULTI: AgentSnapshot = {
    threadId: 'demo',
    seq: 5,
    items: [
        {
            id: 'u-1',
            seq: 1,
            at: 1,
            type: 'chat',
            author: { id: 'human:me', name: '我', role: 'human' },
            text: '查一下',
        },
        { id: 'reasoning-r1', seq: 2, at: 2, type: 'reasoning', status: 'done', text: '先想想' },
        {
            id: 'tool-c1',
            seq: 3,
            at: 3,
            type: 'tool',
            status: 'done',
            data: { callId: 'c1', name: 'lookup', input: { q: 1 }, output: { value: 42 } },
        },
        {
            id: 'ask-a1',
            seq: 4,
            at: 4,
            type: 'ask',
            status: 'pending',
            data: {
                ask: {
                    id: 'a1',
                    questions: [
                        { id: 'q1', question: '选哪个？', kind: 'choice', options: [{ value: 'x', label: '选项X' }] },
                    ],
                },
            },
        },
        { id: 'notice-5', seq: 5, at: 5, type: 'notice', text: '后台任务完成' },
    ],
};

describe('AgentChat：reasoning / tool / ask / notice 默认渲染 + 围栏注册', () => {
    it('reasoning / tool / ask / notice 都有无皮肤默认渲染', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={MULTI}>
                <AgentChat />
            </AgentProvider>,
        );
        expect(html).toContain('agent-reasoning');
        expect(html).toContain('思考（3 字）');
        expect(html).toContain('先想想');
        expect(html).toContain('agent-tool');
        expect(html).toContain('lookup（done）');
        expect(html).toContain('42');
        expect(html).toContain('data-ask-id="a1"');
        expect(html).toContain('选哪个？');
        expect(html).toContain('选项X');
        expect(html).toContain('提交');
        expect(html).toContain('agent-notice');
        expect(html).toContain('后台任务完成');
    });

    it('槽位按类型接管（reasoning / tool / ask / notice / markdown）', () => {
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={MULTI}>
                <AgentChat
                    slots={{
                        reasoning: ({ item }) => <i>R:{item.id}</i>,
                        tool: ({ item }) => <i>T:{item.id}</i>,
                        ask: ({ item }) => <i>Q:{item.id}</i>,
                        notice: ({ item }) => <i>N:{item.id}</i>,
                        markdown: ({ text }) => <em>MD:{text}</em>,
                    }}
                />
            </AgentProvider>,
        );
        expect(html).toContain('R:reasoning-r1');
        expect(html).toContain('T:tool-c1');
        expect(html).toContain('Q:ask-a1');
        expect(html).toContain('N:notice-5');
        expect(html).toContain('MD:查一下');
        expect(html).not.toContain('agent-reasoning');
    });

    it('chat 文本里的 ```lang 围栏：缺省 pre code；注册渲染器后交给它', () => {
        const snap: AgentSnapshot = {
            threadId: 'demo',
            seq: 1,
            items: [
                {
                    id: 'b-1',
                    seq: 1,
                    at: 1,
                    type: 'chat',
                    author: { id: 'bot', name: 'bot', role: 'bot' },
                    text: '看：\n```demo\nX\n```',
                },
            ],
        };
        const render = (): string =>
            renderToStaticMarkup(
                <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={snap}>
                    <AgentChat />
                </AgentProvider>,
            );
        const plain = render();
        expect(plain).toContain('agent-chat-code');
        expect(plain).toContain('data-language="demo"');
        expect(plain).toContain('X');

        registerFenceRenderer('demo', ({ code }) => <div data-custom-fence>{code}</div>);
        try {
            const rendered = render();
            expect(rendered).toContain('data-custom-fence');
            expect(rendered).not.toContain('agent-chat-code');
        } finally {
            clearFenceRenderers();
        }
    });
});

describe('splitFences', () => {
    it('拆 text / code；未闭合围栏回退 text', () => {
        expect(splitFences('a\n```ts\nconst x = 1\n```\nb')).toEqual([
            { kind: 'text', text: 'a' },
            { kind: 'code', language: 'ts', code: 'const x = 1' },
            { kind: 'text', text: 'b' },
        ]);
        expect(splitFences('a\n```ts\nxx')).toEqual([{ kind: 'text', text: 'a\n```ts\nxx' }]);
        expect(splitFences('纯文本')).toEqual([{ kind: 'text', text: '纯文本' }]);
    });

    it('normalizeFences：修补粘在正文末尾的开启围栏 / 粘在代码末尾的关闭围栏', () => {
        expect(normalizeFences('a\n```ts\nconst x = 1\n```\nb')).toBe('a\n```ts\nconst x = 1\n```\nb');
        expect(normalizeFences('批 1 等你验收。```mermaid\nA-->B\n```')).toBe(
            '批 1 等你验收。\n```mermaid\nA-->B\n```',
        );
        expect(normalizeFences('```ts\nconst x = 1```')).toBe('```ts\nconst x = 1\n```');
        expect(normalizeFences('```ts\nconst x = 1\n```后续正文')).toBe('```ts\nconst x = 1\n```\n后续正文');
        // 行尾裸 ``` 不开围栏（防误伤正文）；代码行中间的 ``` 也不关围栏（举例说明）
        expect(normalizeFences('围栏用 ```')).toBe('围栏用 ```');
        expect(normalizeFences('```md\n用 ``` 包起来\n```')).toBe('```md\n用 ``` 包起来\n```');
    });

    it('splitFences：围栏粘连（缺换行）时三块 mermaid 都能拆出来', () => {
        const text = [
            '```mermaid',
            'flowchart TB',
            '  A --> B',
            '```',
            '',
            '批 1 等你验收。```mermaid',
            'sequenceDiagram',
            '  U->>B: hi',
            '```',
            '',
            '```mermaid',
            'flowchart LR',
            '  A --> B',
            '```',
        ].join('\n');
        const blocks = splitFences(text);
        const codes = blocks.filter(
            (block): block is Extract<(typeof blocks)[number], { kind: 'code' }> => block.kind === 'code',
        );
        expect(codes).toHaveLength(3);
        expect(codes[1]).toEqual({ kind: 'code', language: 'mermaid', code: 'sequenceDiagram\n  U->>B: hi' });
        expect(blocks.some((block) => block.kind === 'text' && block.text.includes('批 1 等你验收。'))).toBe(true);
    });
});

describe('stepsOf + step 条目默认渲染', () => {
    it('stepsOf：只取 type=step 的 data.stepInfo，按 step 升序', () => {
        const items = [
            { id: 's1', seq: 1, at: 1, type: 'step', data: { stepInfo: { step: 1, modelKey: 'm' } } },
            { id: 'c1', seq: 2, at: 2, type: 'chat', text: 'hi' },
            { id: 's0', seq: 3, at: 3, type: 'step', data: { stepInfo: { step: 0, modelKey: 'm' } } },
            { id: 'bad', seq: 4, at: 4, type: 'step', data: {} },
        ] as unknown as AgentSnapshot['items'];
        expect(stepsOf(items).map((info) => info.step)).toEqual([0, 1]);
    });

    it('AgentChat 默认渲染 step 条目（步骤序号 / 模型 / 用量 / 耗时）；slots.step 可接管', () => {
        const snap: AgentSnapshot = {
            ...SNAPSHOT,
            items: [
                {
                    id: 'step-r1-0',
                    seq: 1,
                    at: 1,
                    type: 'step',
                    status: 'done',
                    data: {
                        stepInfo: {
                            step: 0,
                            modelKey: 'm',
                            usage: { inputTokens: 10, outputTokens: 5 },
                            durationMs: 12,
                            status: 'ok',
                        },
                    },
                },
            ],
        };
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={snap}>
                <AgentChat />
            </AgentProvider>,
        );
        expect(html).toContain('agent-step');
        expect(html).toContain('步骤 0');
        expect(html).toContain('输入 10 / 输出 5 tokens');
        expect(html).toContain('12ms');

        const custom = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={snap}>
                <AgentChat slots={{ step: ({ item }) => <b>S:{item.id}</b> }} />
            </AgentProvider>,
        );
        expect(custom).toContain('S:step-r1-0');
    });
});

describe('context.usage 归约', () => {
    it('fromSnapshot 从最后一条 step 还原 contextUsage（刷新后保留占用）', () => {
        const state = fromSnapshot({
            ...SNAPSHOT,
            model: {
                modelKey: 'acc@p/m1',
                options: [{ modelKey: 'acc@p/m1', provider: 'p', account: 'acc', model: 'm1', contextWindow: 8000 }],
            },
            items: [
                ...SNAPSHOT.items,
                {
                    id: 'step-r1-0',
                    seq: 3,
                    at: 1,
                    type: 'step',
                    data: { stepInfo: { step: 0, modelKey: 'acc@p/m1', usage: { inputTokens: 1000 } } },
                },
            ],
        });
        expect(state.contextUsage).toEqual({ tokens: 1000, windowTokens: 8000 });
    });

    it('context.usage 事件更新 contextUsage（tokens / windowTokens），缺省保留已有值', () => {
        let state = emptyConversation('demo');
        expect(state.contextUsage).toBeUndefined();
        state = applyAgentEvent(state, { type: 'context.usage', runId: 'r1', tokens: 1000, windowTokens: 8000 });
        expect(state.contextUsage).toEqual({ tokens: 1000, windowTokens: 8000 });
        state = applyAgentEvent(state, { type: 'context.usage', runId: 'r2', tokens: 2000 });
        expect(state.contextUsage).toEqual({ tokens: 2000, windowTokens: 8000 });
    });
});

describe('模型配置（model / model.changed / useAgent）', () => {
    const OPTIONS = [{ modelKey: 'acc@p/m1', provider: 'p', account: 'acc', model: 'm1', efforts: ['low', 'high'] }];

    it('fromSnapshot 带出 model；model.changed 事件更新 model', () => {
        const state = fromSnapshot({
            ...SNAPSHOT,
            model: { modelKey: 'acc@p/m1', reasoningEffort: 'high', options: OPTIONS },
        });
        expect(state.model).toEqual({ modelKey: 'acc@p/m1', reasoningEffort: 'high', options: OPTIONS });
        const next = applyAgentEvent(state, {
            type: 'model.changed',
            model: { modelKey: 'acc@p/m1', reasoningEffort: 'low', options: OPTIONS },
        });
        expect(next.model?.reasoningEffort).toBe('low');
    });

    it('useAgent 暴露 model / models / setModel', () => {
        function Probe(): React.JSX.Element {
            const { model, models, setModel } = useAgent();
            return (
                <div>
                    {model?.modelKey ?? 'none'}|{model?.reasoningEffort ?? 'default'}|{models.length}|{typeof setModel}
                </div>
            );
        }
        const html = renderToStaticMarkup(
            <AgentProvider
                client={createMockClient()}
                threadId="demo"
                initialSnapshot={{
                    ...SNAPSHOT,
                    model: { modelKey: 'acc@p/m1', reasoningEffort: 'high', options: OPTIONS },
                }}
            >
                <Probe />
            </AgentProvider>,
        );
        expect(html).toContain('acc@p/m1|high|1|function');
    });
});

describe('技能（skills / /skill 引用）', () => {
    const SKILLS = [{ name: 'demo', desc: '演示技能', source: 'custom', userInvocable: true }];

    it('fromSnapshot 带出 skills；useAgent 暴露 skills', () => {
        expect(fromSnapshot({ ...SNAPSHOT, skills: SKILLS }).skills).toEqual(SKILLS);
        function Probe(): React.JSX.Element {
            const { skills } = useAgent();
            return <div>{skills.map((skill) => skill.name).join(',')}</div>;
        }
        const html = renderToStaticMarkup(
            <AgentProvider
                client={createMockClient()}
                threadId="demo"
                initialSnapshot={{ ...SNAPSHOT, skills: SKILLS }}
            >
                <Probe />
            </AgentProvider>,
        );
        expect(html).toContain('demo');
    });

    it('chat 里的 /skill:<名> 渲染成引用块；slots.skillCitation 可接管', () => {
        const snap: AgentSnapshot = {
            threadId: 'demo',
            seq: 1,
            items: [
                {
                    id: 'u-1',
                    seq: 1,
                    at: 1,
                    type: 'chat',
                    author: { id: 'human:me', name: '我', role: 'human' },
                    text: '/skill:demo 你好',
                    data: { skills: [{ ...SKILLS[0], content: '正文' }] },
                },
            ],
        };
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={snap}>
                <AgentChat />
            </AgentProvider>,
        );
        expect(html).toContain('agent-skill-citation');
        expect(html).toContain('data-skill="demo"');
        const custom = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={snap}>
                <AgentChat slots={{ skillCitation: ({ skill }) => <b>CITE:{skill.name}</b> }} />
            </AgentProvider>,
        );
        expect(custom).toContain('CITE:demo');
    });
});

describe('结构化上下文（context / context.changed）', () => {
    it('fromSnapshot 带出 context；context.changed 更新；useAgent 暴露 context', () => {
        const ctx = { vars: { cwd: { path: '/tmp' } }, mounts: { 'skill:demo': { desc: '演示' } } };
        const state = fromSnapshot({ ...SNAPSHOT, context: ctx });
        expect(state.context).toEqual(ctx);
        const next = applyAgentEvent(state, { type: 'context.changed', context: { vars: { cwd: { path: '/x' } } } });
        expect(next.context).toEqual({ vars: { cwd: { path: '/x' } } });

        function Probe(): React.JSX.Element {
            const { context } = useAgent();
            return <div>{JSON.stringify(context?.vars ?? {})}</div>;
        }
        const html = renderToStaticMarkup(
            <AgentProvider client={createMockClient()} threadId="demo" initialSnapshot={{ ...SNAPSHOT, context: ctx }}>
                <Probe />
            </AgentProvider>,
        );
        expect(html).toContain('/tmp');
    });
});

describe('轮内进展 / 实时用量（progress / turn.usage）', () => {
    it('progress 存成 BotProgress 同形；turn.usage 取累计值；run.finished 清掉两份 ephemeral', () => {
        let state = emptyConversation('demo');
        state = applyAgentEvent(state, { type: 'run.started', runId: 'r1', at: 1000 });
        expect(state.liveTurn?.startedAt).toBe(1000);
        state = applyAgentEvent(state, {
            type: 'progress',
            runId: 'r1',
            botId: 'demo',
            awaiting: 'model-first',
            step: 1,
            idleMs: 250,
            alive: false,
            stage: 'quiet',
        });
        expect(state.progress).toMatchObject({ awaiting: 'model-first', step: 1, idleMs: 250, alive: false, stage: 'quiet' });
        expect(typeof state.progress?.at).toBe('number');
        state = applyAgentEvent(state, {
            type: 'turn.usage',
            runId: 'r1',
            step: 2,
            modelKey: 'demo@x/y',
            usage: { inputTokens: 10, outputTokens: 2 },
            cost: 0.001,
            running: { usage: { inputTokens: 100, outputTokens: 20 }, cost: 0.011, requests: 2 },
        });
        expect(state.liveTurn?.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
        expect(state.liveTurn?.cost).toBe(0.011);
        expect(state.liveTurn?.modelKey).toBe('demo@x/y');
        state = applyAgentEvent(state, { type: 'run.finished', runId: 'r1', reason: 'done' });
        expect(state.progress).toBeUndefined();
        expect(state.liveTurn).toBeUndefined();
        expect(state.running).toBe(false);
    });
});
