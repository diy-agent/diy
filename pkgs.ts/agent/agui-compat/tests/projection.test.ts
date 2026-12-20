// projection.test.ts —— AgentEvent → AG-UI 1.0 投影 + RunAgentInput 解析（纯函数）。
//
// 钉的判据：
//   ① 流的第一条永远是 RUN_STARTED（run.started 之前的 item 先缓冲，RUN_STARTED 之后再出）；
//   ② 文本 / 推理 / 工具 的 START → CONTENT → END 配对，块切换前自动补 END；
//   ③ diy 特有事件（progress / turn.usage / context.changed …）走 CUSTOM（name 前缀 diy.）；
//   ④ tool / reasoning item 是重复物不重发；a2ui → ACTIVITY_SNAPSHOT；chat / step … → CUSTOM diy.item；
//   ⑤ run.finished → RUN_FINISHED（outcome / usage / metadata.diy）、run.failed → RUN_ERROR；
//   ⑥ 截断的流 close() 只补 END，不伪造 RUN_FINISHED；
//   ⑦ RunAgentInput → diy 命令：state → state.patch、forwardedProps.modelKey → model.set、末条 user → user.message。

import { describe, expect, it } from 'vitest';

import type { AgentEvent } from '@diy-agent/agent-protocol';

import {
    commandsOf,
    createAguiProjector,
    parseRunAgentInput,
    type AguiEvent,
    type AguiRunFinishedEvent,
    type AguiRunStartedEvent,
} from '../src/index';

const THREAD = 'default/agui-bench';
const NOW = 1_700_000_000_000;

function projectAll(events: readonly AgentEvent[], runId = 'run-1'): AguiEvent[] {
    const projector = createAguiProjector({ threadId: THREAD, runId, now: () => NOW });
    return events.flatMap((event) => projector.project(event));
}

const USER_ITEM: AgentEvent = {
    type: 'item',
    item: {
        id: 'u-diy-1',
        at: 1,
        type: 'chat',
        author: { id: 'human:me', name: '我', role: 'human' },
        status: 'done',
        text: '在吗',
    },
};

describe('createAguiProjector', () => {
    it('文本一轮：RUN_STARTED 首发（被缓冲的 user item 以 CUSTOM diy.item 带出）→ 文本 START/CONTENT*/END → RUN_FINISHED', () => {
        const out = projectAll([
            USER_ITEM,
            { type: 'run.started', runId: 'diy-run-1', at: NOW },
            { type: 'text.delta', runId: 'diy-run-1', delta: '你' },
            { type: 'text.delta', runId: 'diy-run-1', delta: '好' },
            {
                type: 'run.finished',
                runId: 'diy-run-1',
                reason: 'done',
                usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 4 },
                cost: 0.001,
            },
        ]);

        expect(out.map((event) => event.type)).toEqual([
            'RUN_STARTED',
            'CUSTOM',
            'TEXT_MESSAGE_START',
            'TEXT_MESSAGE_CONTENT',
            'TEXT_MESSAGE_CONTENT',
            'TEXT_MESSAGE_END',
            'RUN_FINISHED',
        ]);
        // chat 条目走 CUSTOM diy.item（diy 的 UI 靠它落定时间线；标准客户端忽略即可）
        expect(out[1]).toMatchObject({ type: 'CUSTOM', name: 'diy.item', value: { type: 'chat', text: '在吗' } });

        const started = out[0] as AguiRunStartedEvent;
        expect(started.threadId).toBe(THREAD);
        expect(started.runId).toBe('run-1');
        expect(started.timestamp).toBe(NOW);

        const deltas = out
            .filter(
                (event): event is Extract<AguiEvent, { type: 'TEXT_MESSAGE_CONTENT' }> =>
                    event.type === 'TEXT_MESSAGE_CONTENT',
            )
            .map((event) => event.delta);
        expect(deltas.join('')).toBe('你好');

        const finished = out.at(-1) as AguiRunFinishedEvent;
        expect(finished.threadId).toBe(THREAD);
        expect(finished.runId).toBe('run-1');
        expect(finished.outcome).toEqual({ type: 'success' });
        expect(finished.usage).toEqual([{ inputTokens: 10, outputTokens: 2, cachedInputTokens: 4, totalTokens: 12 }]);
        expect(finished.metadata).toEqual({ diy: { reason: 'done', cost: 0.001 } });
    });

    it('runId 缺省用 diy 内部 runId（不传 options.runId 时）', () => {
        const projector = createAguiProjector({ threadId: THREAD, now: () => NOW });
        const out = [
            ...projector.project({ type: 'run.started', runId: 'diy-run-9', at: NOW }),
            ...projector.project({ type: 'run.finished', runId: 'diy-run-9', reason: 'done' }),
        ];
        expect(out[0]).toMatchObject({ type: 'RUN_STARTED', runId: 'diy-run-9' });
        expect(out.at(-1)).toMatchObject({ type: 'RUN_FINISHED', runId: 'diy-run-9' });
    });

    it('推理 → 工具 → 文本：块切换自动补 END；工具 START/ARGS/END + RESULT', () => {
        const out = projectAll([
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'reasoning.delta', runId: 'r1', delta: '想一下…' },
            { type: 'tool.call', runId: 'r1', callId: 'c1', name: 'now', input: { tz: 'UTC' } },
            { type: 'tool.result', runId: 'r1', callId: 'c1', output: { now: '2026-12-20T00:00:00Z' } },
            { type: 'text.delta', runId: 'r1', delta: '现在时间…' },
            { type: 'run.finished', runId: 'r1', reason: 'done' },
        ]);

        expect(out.map((event) => event.type)).toEqual([
            'RUN_STARTED',
            'REASONING_START',
            'REASONING_MESSAGE_START',
            'REASONING_MESSAGE_CONTENT',
            'REASONING_MESSAGE_END',
            'REASONING_END',
            'TOOL_CALL_START',
            'TOOL_CALL_ARGS',
            'TOOL_CALL_END',
            'TOOL_CALL_RESULT',
            'TEXT_MESSAGE_START',
            'TEXT_MESSAGE_CONTENT',
            'TEXT_MESSAGE_END',
            'RUN_FINISHED',
        ]);

        const callStart = out.find((event) => event.type === 'TOOL_CALL_START');
        expect(callStart).toMatchObject({ toolCallId: 'c1', toolCallName: 'now' });
        const args = out.find((event) => event.type === 'TOOL_CALL_ARGS');
        expect(args).toMatchObject({ toolCallId: 'c1', delta: JSON.stringify({ tz: 'UTC' }) });
        const result = out.find((event) => event.type === 'TOOL_CALL_RESULT');
        expect(result).toMatchObject({
            toolCallId: 'c1',
            role: 'tool',
            content: JSON.stringify({ now: '2026-12-20T00:00:00Z' }),
        });
    });

    it('diy 特有事件走 CUSTOM：progress / turn.usage / model.changed / context.changed / notice / ask', () => {
        const out = projectAll([
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'progress', awaiting: 'tool:read', idleMs: 120, alive: true, stage: 'quiet' },
            {
                type: 'turn.usage',
                runId: 'r1',
                step: 1,
                modelKey: 'm1',
                usage: { inputTokens: 100, outputTokens: 20 },
                cost: 0.01,
            },
            { type: 'model.changed', model: { modelKey: 'm2' } },
            { type: 'context.changed', context: { vars: { cwd: { path: '/tmp' } } } },
            { type: 'notice', kind: 'compacted', text: '折叠了 2 条' },
            {
                type: 'ask',
                runId: 'r1',
                ask: {
                    id: 'ask-1',
                    questions: [{ id: 'q1', question: '选哪个？', kind: 'choice' }],
                } as unknown as Extract<AgentEvent, { type: 'ask' }>['ask'],
            },
            { type: 'run.finished', runId: 'r1', reason: 'done' },
        ]);

        const customs = out.filter((event): event is Extract<AguiEvent, { type: 'CUSTOM' }> => event.type === 'CUSTOM');
        expect(customs.map((event) => event.name)).toEqual([
            'diy.progress',
            'diy.turn.usage',
            'diy.model.changed',
            'diy.context.changed',
            'diy.notice',
            'diy.ask',
        ]);
        expect(customs[1]!.value).toMatchObject({ step: 1, modelKey: 'm1', cost: 0.01 });
        // 其余全部是标准事件
        expect(out.filter((event) => event.type !== 'CUSTOM').map((event) => event.type)).toEqual([
            'RUN_STARTED',
            'RUN_FINISHED',
        ]);
    });

    it('item 映射：tool / reasoning 重复物丢弃；a2ui → ACTIVITY_SNAPSHOT；chat / step … → CUSTOM diy.item', () => {
        const out = projectAll([
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'item', item: { id: 't-1', at: 1, type: 'tool', data: { callId: 'c1' } } },
            { type: 'item', item: { id: 'r-1', at: 1, type: 'reasoning', text: '想' } },
            { type: 'item', item: { id: 'a-1', at: 1, type: 'a2ui', text: '{"version":"1.0"}' } },
            { type: 'item', item: { id: 's-1', at: 1, type: 'step', text: '第 1 步' } },
            { type: 'item', item: { id: 'c-1', at: 1, type: 'chat', text: '答' } },
            { type: 'run.finished', runId: 'r1', reason: 'done' },
        ]);

        expect(out.map((event) => event.type)).toEqual([
            'RUN_STARTED',
            'ACTIVITY_SNAPSHOT',
            'CUSTOM',
            'CUSTOM',
            'RUN_FINISHED',
        ]);
        expect(out[1]).toMatchObject({
            type: 'ACTIVITY_SNAPSHOT',
            messageId: 'a-1',
            activityType: 'a2ui',
            content: { text: '{"version":"1.0"}' },
        });
        expect(out[2]).toMatchObject({ type: 'CUSTOM', name: 'diy.item', value: { id: 's-1', type: 'step' } });
        expect(out[3]).toMatchObject({ type: 'CUSTOM', name: 'diy.item', value: { id: 'c-1', type: 'chat' } });
    });

    it('chat 条目落定前先闭合文本块：TEXT_MESSAGE_END 在 CUSTOM diy.item 之前；step 条目不拆文本块', () => {
        const out = projectAll([
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'text.delta', runId: 'r1', delta: '答' },
            { type: 'item', item: { id: 's-1', at: 1, type: 'step', text: '第 1 步' } },
            { type: 'item', item: { id: 'b1', at: 1, type: 'chat', text: '答' } },
            { type: 'run.finished', runId: 'r1', reason: 'done' },
        ]);
        expect(out.map((event) => event.type)).toEqual([
            'RUN_STARTED',
            'TEXT_MESSAGE_START',
            'TEXT_MESSAGE_CONTENT',
            'CUSTOM', // step item：文本块仍然开着（后续 delta 继续同一个 TEXT_MESSAGE）
            'TEXT_MESSAGE_END',
            'CUSTOM', // chat item
            'RUN_FINISHED',
        ]);
        expect(out[3]).toMatchObject({ type: 'CUSTOM', name: 'diy.item', value: { type: 'step' } });
        expect(out[5]).toMatchObject({ type: 'CUSTOM', name: 'diy.item', value: { type: 'chat' } });
    });

    it('命令流（没有 run.started）：begin() 用请求 runId 开流 + 冲出缓冲，finishCommand() 补 RUN_FINISHED(success, reason=command)', () => {
        const projector = createAguiProjector({ threadId: THREAD, runId: 'cmd-1', now: () => NOW });
        const out: AguiEvent[] = [];
        out.push(...projector.project({ type: 'model.changed', model: { modelKey: 'm2' } }));
        out.push(...projector.project({ type: 'notice', kind: 'cancelled', text: '已请求取消当前轮' }));
        out.push(...projector.begin());
        out.push(...projector.finishCommand());
        expect(out.map((event) => event.type)).toEqual(['RUN_STARTED', 'CUSTOM', 'CUSTOM', 'RUN_FINISHED']);
        expect(out[0]).toMatchObject({ type: 'RUN_STARTED', runId: 'cmd-1' });
        expect(out[1]).toMatchObject({ type: 'CUSTOM', name: 'diy.model.changed' });
        expect(out.at(-1)).toMatchObject({
            type: 'RUN_FINISHED',
            runId: 'cmd-1',
            outcome: { type: 'success' },
            metadata: { diy: { reason: 'command' } },
        });
        expect(projector.begin()).toEqual([]);
        expect(projector.finishCommand()).toEqual([]);
    });

    it('state → STATE_SNAPSHOT；run.failed → RUN_ERROR；cancelled → outcome cancelled', () => {
        const stateOut = projectAll([
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'state', state: { city: 'NYC' } },
            { type: 'run.finished', runId: 'r1', reason: 'done' },
        ]);
        expect(stateOut[1]).toEqual({ type: 'STATE_SNAPSHOT', snapshot: { city: 'NYC' }, timestamp: NOW });

        const errOut = projectAll([
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'run.failed', runId: 'r1', message: '模型挂了' },
        ]);
        expect(errOut.at(-1)).toMatchObject({
            type: 'RUN_ERROR',
            message: '模型挂了',
            metadata: { diy: { runId: 'r1' } },
        });

        const cancelOut = projectAll([
            { type: 'run.started', runId: 'r1', at: NOW },
            { type: 'run.finished', runId: 'r1', reason: 'cancelled' },
        ]);
        expect(cancelOut.at(-1)).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } });
    });

    it('截断：close() 只补未闭合块的 END，不伪造 RUN_FINISHED；终态后不再投影', () => {
        const projector = createAguiProjector({ threadId: THREAD, runId: 'run-1', now: () => NOW });
        const out: AguiEvent[] = [];
        out.push(...projector.project({ type: 'run.started', runId: 'r1', at: NOW }));
        out.push(...projector.project({ type: 'text.delta', runId: 'r1', delta: '半截' }));
        expect(projector.finished).toBe(false);
        out.push(...projector.close());

        expect(out.map((event) => event.type)).toEqual([
            'RUN_STARTED',
            'TEXT_MESSAGE_START',
            'TEXT_MESSAGE_CONTENT',
            'TEXT_MESSAGE_END',
        ]);
        expect(out.some((event) => event.type === 'RUN_FINISHED')).toBe(false);
        expect(projector.project({ type: 'text.delta', runId: 'r1', delta: '迟到' })).toEqual([]);

        const done = createAguiProjector({ threadId: THREAD, runId: 'run-1', now: () => NOW });
        done.project({ type: 'run.started', runId: 'r1', at: NOW });
        done.project({ type: 'run.finished', runId: 'r1', reason: 'done' });
        expect(done.close()).toEqual([]);
        expect(done.finished).toBe(true);
    });
});

describe('parseRunAgentInput + commandsOf', () => {
    it('最后一条 user 消息（string / 内容块数组）→ user.message', () => {
        const parsed = parseRunAgentInput({
            threadId: THREAD,
            runId: 'run-1',
            messages: [
                { id: 'm1', role: 'user', content: '旧消息' },
                { id: 'm2', role: 'assistant', content: '答' },
                {
                    id: 'm3',
                    role: 'user',
                    content: [
                        { type: 'text', text: '在' },
                        { type: 'text', text: '吗' },
                    ],
                },
            ],
        });
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.input.text).toBe('在吗');
        expect(commandsOf(parsed.input)).toEqual([{ type: 'user.message', text: '在吗' }]);
    });

    it('state → 先 state.patch；forwardedProps.modelKey/reasoningEffort → model.set；agentId 透传', () => {
        const parsed = parseRunAgentInput({
            threadId: THREAD,
            runId: 'run-1',
            messages: [{ id: 'm1', role: 'user', content: 'hi' }],
            state: { city: 'NYC' },
            forwardedProps: { agentId: 'reviewer', modelKey: 'm2', reasoningEffort: 'high' },
        });
        expect(parsed.ok).toBe(true);
        if (!parsed.ok) return;
        expect(parsed.input.agentId).toBe('reviewer');
        expect(commandsOf(parsed.input)).toEqual([
            { type: 'state.patch', patch: { city: 'NYC' } },
            { type: 'model.set', modelKey: 'm2', reasoningEffort: 'high' },
            { type: 'user.message', text: 'hi' },
        ]);
    });

    it('forwardedProps.command → diy 命令通道（无 user 消息也可；state/modelKey 仍先走）', () => {
        const base = { threadId: THREAD, runId: 'run-1', messages: [] };
        const cancel = parseRunAgentInput({ ...base, forwardedProps: { command: { type: 'run.cancel' } } });
        expect(cancel.ok).toBe(true);
        if (cancel.ok) expect(commandsOf(cancel.input)).toEqual([{ type: 'run.cancel' }]);

        const compact = parseRunAgentInput({
            ...base,
            forwardedProps: { command: { type: 'compact', keepTurns: 2, summarize: true } },
        });
        expect(compact.ok).toBe(true);
        if (compact.ok) {
            expect(compact.input.text).toBeUndefined();
            expect(commandsOf(compact.input)).toEqual([{ type: 'compact', keepTurns: 2, summarize: true }]);
        }

        const withUser = parseRunAgentInput({
            ...base,
            messages: [{ id: 'm1', role: 'user', content: 'hi' }],
            state: { k: 1 },
            forwardedProps: { command: { type: 'skill.load', name: 'demo' }, modelKey: 'm2' },
        });
        expect(withUser.ok).toBe(true);
        if (withUser.ok) {
            expect(commandsOf(withUser.input)).toEqual([
                { type: 'state.patch', patch: { k: 1 } },
                { type: 'model.set', modelKey: 'm2' },
                { type: 'skill.load', name: 'demo' },
                { type: 'user.message', text: 'hi' },
            ]);
        }

        // 命令通道的坏输入
        expect(parseRunAgentInput({ ...base, forwardedProps: { command: 'run.cancel' } }).ok).toBe(false);
        expect(parseRunAgentInput({ ...base, forwardedProps: { command: { type: 'nope' } } }).ok).toBe(false);
        expect(
            parseRunAgentInput({ ...base, forwardedProps: { command: { type: 'user.message', text: 'x' } } }).ok,
        ).toBe(false);
        expect(parseRunAgentInput({ ...base, forwardedProps: { command: { type: 'skill.load' } } }).ok).toBe(false);
        // 空 state 对象也算 state（= 一条空的 state.patch，不再被拒）
        const emptyState = parseRunAgentInput({ ...base, state: {} });
        expect(emptyState.ok).toBe(true);
        if (emptyState.ok) expect(commandsOf(emptyState.input)).toEqual([{ type: 'state.patch', patch: {} }]);

        // 没有 user 消息也没有命令 → 仍然拒
        expect(parseRunAgentInput(base).ok).toBe(false);
    });

    it('坏输入被拒（400 之前就拦下）：非对象 / 缺 threadId / 缺 runId / 缺 messages / 无 user / 无文本', () => {
        const base = { threadId: THREAD, runId: 'run-1', messages: [{ id: 'm1', role: 'user', content: 'hi' }] };
        expect(parseRunAgentInput(null).ok).toBe(false);
        expect(parseRunAgentInput([]).ok).toBe(false);
        expect(parseRunAgentInput({ ...base, threadId: '' }).ok).toBe(false);
        expect(parseRunAgentInput({ ...base, runId: undefined }).ok).toBe(false);
        expect(parseRunAgentInput({ ...base, messages: undefined }).ok).toBe(false);
        expect(parseRunAgentInput({ ...base, messages: [{ id: 'm1', role: 'assistant', content: 'hi' }] }).ok).toBe(
            false,
        );
        expect(parseRunAgentInput({ ...base, messages: [{ id: 'm1', role: 'user', content: 1 }] }).ok).toBe(false);
        expect(parseRunAgentInput({ ...base, messages: [{ role: 'user', content: 'hi' }] }).ok).toBe(false);
    });
});
