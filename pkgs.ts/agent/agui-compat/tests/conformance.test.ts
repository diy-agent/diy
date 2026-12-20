// conformance.test.ts —— AG-UI 1.0 **producer 侧**规则自查回归（u19）。
//
// 官方 68 条 conformance fixture（`ag-ui` 仓 `spec/1.0/conformance/streams/*.json`）是**消费端**口径
// （chunk 展开 / era shims / 未知事件容忍 / warnings…），要真跑得接官方 runner（`@ag-ui/client` 的
// harness，本包不依赖它——见 docs/plans/2026-12-20-agui-conformance-selfcheck.md）。
//
// 这里做的是另一条腿：把我们**产出**的流喂给一个按 1.0 规范写的 **producer 侧规则校验器**
// （`checkStream`），覆盖我们真正会发的场景（正常一轮 / 取消 / 失败 / 命令流 / 截断 / 多轮并存）。
// 规则来自 spec/1.0 的 lifecycle / text-messages / tool-calls / reasoning / state / activity 页：
//   · 流的第一条必须是 RUN_STARTED（或 RUN_ERROR）；事件 type 必须是协议定义过的；
//   · 终态之后不得再发事件（同一条流上再开新 run 也必须先关旧 run）；
//   · TEXT_MESSAGE_* / REASONING_* / TOOL_CALL_* 必须 START → CONTENT/ARGS → END 配对（messageId/toolCallId）；
//   · TOOL_CALL_RESULT 必须跟在一个已 END 的 toolCallId 上；
//   · RUN_FINISHED 只允许 schema 里的 outcome（success/cancelled/interrupt）；RUN_ERROR 要有非空 message；
//   · STATE_SNAPSHOT 要有 snapshot 字段；ACTIVITY_SNAPSHOT 要有 messageId/activityType/content。

import { describe, expect, it } from 'vitest';

import type { AgentEvent } from '@diy-agent/agent-protocol';
import type { AgentRuntime } from '@diy-agent/agent-runtime';

import { createAguiProjector, parseRunAgentInput, runAgui, type AguiEvent } from '../src/index';

/** 协议定义的 event type 全集（agui-types.ts 里的 AguiEvent union；CUSTOM 也算） */
const KNOWN_TYPES = new Set([
    'RUN_STARTED',
    'RUN_FINISHED',
    'RUN_ERROR',
    'TEXT_MESSAGE_START',
    'TEXT_MESSAGE_CONTENT',
    'TEXT_MESSAGE_END',
    'REASONING_START',
    'REASONING_MESSAGE_START',
    'REASONING_MESSAGE_CONTENT',
    'REASONING_MESSAGE_END',
    'REASONING_END',
    'TOOL_CALL_START',
    'TOOL_CALL_ARGS',
    'TOOL_CALL_END',
    'TOOL_CALL_RESULT',
    'STATE_SNAPSHOT',
    'ACTIVITY_SNAPSHOT',
    'CUSTOM',
]);

/** 1.0 的 outcome 三选一（未写明 = success） */
const OUTCOMES = new Set(['success', 'cancelled', 'interrupt']);

interface Violations {
    errors: string[];
}

/**
 * producer 侧校验：喂一条**已经产出**的流（按序）。`truncated` 模式下允许有未闭合块（截断语义：
 * 不许有 RUN_FINISHED/RUN_ERROR，也不许伪造 outcome）。
 */
function checkStream(events: readonly AguiEvent[], opts?: { truncated?: boolean }): Violations {
    const errors: string[] = [];
    let closed = false;
    let sawTerminal = false;
    const openText = new Set<string>();
    const openReasoningStart = new Set<string>();
    const openReasoningMessage = new Set<string>();
    const openTools = new Set<string>();
    const endedTools = new Set<string>();

    const err = (i: number, message: string): void => {
        errors.push(`#${String(i)} ${(events[i] as { type?: string }).type ?? '?'}: ${message}`);
    };

    events.forEach((raw, i) => {
        const event = raw as Record<string, unknown> & { type: string };
        if (typeof event.type !== 'string' || !KNOWN_TYPES.has(event.type)) {
            err(i, 'unknown event type');
            return;
        }
        if (i === 0 && event.type !== 'RUN_STARTED' && event.type !== 'RUN_ERROR') {
            err(i, 'stream must begin with RUN_STARTED or RUN_ERROR');
        }
        if (sawTerminal && event.type !== 'RUN_STARTED') {
            err(i, 'event after terminal');
        }
        if (closed && event.type !== 'RUN_STARTED') err(i, 'event after stream closed');

        switch (event.type) {
            case 'RUN_STARTED':
                if (typeof event['threadId'] !== 'string' || typeof event['runId'] !== 'string') {
                    err(i, 'RUN_STARTED 缺 threadId/runId');
                }
                sawTerminal = false;
                break;
            case 'RUN_FINISHED': {
                sawTerminal = true;
                if (typeof event['threadId'] !== 'string' || typeof event['runId'] !== 'string') {
                    err(i, 'RUN_FINISHED 缺 threadId/runId');
                }
                const outcome = event['outcome'] as { type?: unknown } | undefined;
                if (outcome !== undefined && (typeof outcome.type !== 'string' || !OUTCOMES.has(outcome.type))) {
                    err(i, `outcome 值不在 schema 内：${JSON.stringify(outcome)}`);
                }
                if (openText.size > 0 || openReasoningMessage.size > 0 || openReasoningStart.size > 0) {
                    err(i, 'RUN_FINISHED 时还有未关闭的消息/推理块');
                }
                if (openTools.size > 0) err(i, 'RUN_FINISHED 时还有未关闭的 tool call');
                break;
            }
            case 'RUN_ERROR': {
                sawTerminal = true;
                if (typeof event['message'] !== 'string' || event['message'] === '') {
                    err(i, 'RUN_ERROR 要有非空 message');
                }
                break;
            }
            case 'TEXT_MESSAGE_START': {
                const id = event['messageId'];
                if (typeof id !== 'string' || id === '') err(i, 'TEXT_MESSAGE_START 缺 messageId');
                else openText.add(id);
                break;
            }
            case 'TEXT_MESSAGE_CONTENT': {
                const id = event['messageId'];
                if (typeof id !== 'string' || !openText.has(id)) err(i, 'TEXT_MESSAGE_CONTENT 的 messageId 未 START');
                if (typeof event['delta'] !== 'string') err(i, 'delta 必须是 string');
                break;
            }
            case 'TEXT_MESSAGE_END': {
                const id = event['messageId'];
                if (typeof id !== 'string' || !openText.has(id)) err(i, 'TEXT_MESSAGE_END 的 messageId 未 START');
                else openText.delete(id);
                break;
            }
            case 'REASONING_START': {
                const id = event['messageId'];
                if (typeof id !== 'string' || id === '') err(i, 'REASONING_START 缺 messageId');
                else openReasoningStart.add(id);
                break;
            }
            case 'REASONING_MESSAGE_START': {
                const id = event['messageId'];
                if (typeof id !== 'string' || !openReasoningStart.has(id)) {
                    err(i, 'REASONING_MESSAGE_START 缺/没有对应的 REASONING_START');
                } else openReasoningMessage.add(id);
                if (event['role'] !== 'reasoning') err(i, 'REASONING_MESSAGE_START.role 必须是 reasoning');
                break;
            }
            case 'REASONING_MESSAGE_CONTENT': {
                const id = event['messageId'];
                if (typeof id !== 'string' || !openReasoningMessage.has(id)) {
                    err(i, 'REASONING_MESSAGE_CONTENT 的 messageId 未 MESSAGE_START');
                }
                break;
            }
            case 'REASONING_MESSAGE_END': {
                const id = event['messageId'];
                if (typeof id !== 'string' || !openReasoningMessage.has(id)) {
                    err(i, 'REASONING_MESSAGE_END 的 messageId 未 MESSAGE_START');
                } else openReasoningMessage.delete(id);
                break;
            }
            case 'REASONING_END': {
                const id = event['messageId'];
                if (typeof id !== 'string' || !openReasoningStart.has(id)) err(i, 'REASONING_END 的 messageId 未 START');
                else {
                    if (openReasoningMessage.has(id)) err(i, 'REASONING_END 时 REASONING_MESSAGE 未 END');
                    openReasoningStart.delete(id);
                }
                break;
            }
            case 'TOOL_CALL_START': {
                const id = event['toolCallId'];
                if (typeof id !== 'string' || id === '') err(i, 'TOOL_CALL_START 缺 toolCallId');
                else openTools.add(id);
                if (typeof event['toolCallName'] !== 'string' || event['toolCallName'] === '') {
                    err(i, 'TOOL_CALL_START 缺 toolCallName');
                }
                break;
            }
            case 'TOOL_CALL_ARGS': {
                const id = event['toolCallId'];
                if (typeof id !== 'string' || !openTools.has(id)) err(i, 'TOOL_CALL_ARGS 的 toolCallId 未 START');
                if (typeof event['delta'] !== 'string') err(i, 'delta 必须是 string');
                break;
            }
            case 'TOOL_CALL_END': {
                const id = event['toolCallId'];
                if (typeof id !== 'string' || !openTools.has(id)) err(i, 'TOOL_CALL_END 的 toolCallId 未 START');
                else {
                    openTools.delete(id);
                    endedTools.add(id);
                }
                break;
            }
            case 'TOOL_CALL_RESULT': {
                const id = event['toolCallId'];
                if (typeof id !== 'string' || !endedTools.has(id)) err(i, 'TOOL_CALL_RESULT 的 toolCallId 没有已 END 的 call');
                if (typeof event['messageId'] !== 'string' || typeof event['content'] !== 'string') {
                    err(i, 'TOOL_CALL_RESULT 缺 messageId/content');
                }
                break;
            }
            case 'STATE_SNAPSHOT':
                if (!('snapshot' in event)) err(i, 'STATE_SNAPSHOT 缺 snapshot');
                break;
            case 'ACTIVITY_SNAPSHOT':
                if (typeof event['messageId'] !== 'string' || typeof event['activityType'] !== 'string') {
                    err(i, 'ACTIVITY_SNAPSHOT 缺 messageId/activityType');
                }
                if (typeof event['content'] !== 'object' || event['content'] === null) {
                    err(i, 'ACTIVITY_SNAPSHOT 缺 content');
                }
                break;
            case 'CUSTOM':
                if (typeof event['name'] !== 'string') err(i, 'CUSTOM 缺 name');
                break;
            default:
                break;
        }
        if (i === events.length - 1) closed = true;
    });

    if (opts?.truncated === true) {
        if (sawTerminal) errors.push('截断流不应有终态事件（RUN_FINISHED / RUN_ERROR）');
    } else if (events.length > 0 && !sawTerminal) {
        errors.push('干净结束的流必须以终态事件收尾（RUN_FINISHED / RUN_ERROR）');
    }
    return { errors };
}

/** 假 runtime：按命令类型回放脚本事件（不需要真 adapter / store） */
function scriptedRuntime(
    script: (command: { type: string }, emit: (event: AgentEvent) => void) => () => void,
    opts?: { snapshotItems?: unknown[] },
): AgentRuntime {
    return {
        store: { load: async () => ({ threadId: 't', seq: 0, items: [] }), append: async () => {} },
        snapshot: async (threadId: string) => ({
            threadId,
            seq: 0,
            items: opts?.snapshotItems ?? [],
            running: false,
        }),
        command: (input) => ({
            subscribe(observer) {
                const cleanup = script(input.command as { type: string }, (event) => observer.next?.(event));
                const finish = setTimeout(() => observer.complete?.(), 30);
                return {
                    unsubscribe() {
                        cleanup();
                        clearTimeout(finish);
                    },
                };
            },
        }),
    } as unknown as AgentRuntime;
}

async function collectAll(gen: AsyncGenerator<AguiEvent>): Promise<AguiEvent[]> {
    const out: AguiEvent[] = [];
    for await (const event of gen) out.push(event);
    return out;
}

function runInput(overrides: Record<string, unknown> = {}) {
    const parsed = parseRunAgentInput({
        threadId: 'default/conformance',
        runId: 'run-1',
        messages: [{ id: 'm1', role: 'user', content: 'hi' }],
        ...overrides,
    });
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.input;
}

const NOW = 1_700_000_000_000;

describe('AG-UI 1.0 producer 规则自查（checkStream）', () => {
    it('正常一轮（推理→工具→状态→a2ui→文本→ask/notice/progress）：零违规，末条 RUN_FINISHED(success)', async () => {
        const runtime = scriptedRuntime((command, emit) => {
            if (command.type !== 'user.message') return () => {};
            emit({
                type: 'item',
                item: { id: 'u1', at: 1, type: 'chat', author: { id: 'human:me', name: '我', role: 'human' }, text: 'hi' },
            });
            setTimeout(() => {
                emit({ type: 'run.started', runId: now() + '-r', at: NOW });
                emit({ type: 'reasoning.delta', runId: 'r', delta: '想' });
                emit({ type: 'tool.call', runId: 'r', callId: 'c1', name: 'now', input: { tz: 'UTC' } });
                emit({ type: 'tool.result', runId: 'r', callId: 'c1', output: { now: 'x' } });
                emit({ type: 'state', state: { k: 1 } });
                emit({ type: 'item', item: { id: 'a1', at: 1, type: 'a2ui', text: '[]' } });
                emit({ type: 'text.delta', runId: 'r', delta: '你' });
                emit({ type: 'text.delta', runId: 'r', delta: '好' });
                emit({
                    type: 'ask',
                    runId: 'r',
                    ask: { id: 'ask-1', questions: [] } as never,
                });
                emit({ type: 'notice', kind: 'compacted', text: 'x' });
                emit({ type: 'progress', awaiting: 'model-stream', idleMs: 1, alive: true });
                emit({
                    type: 'item',
                    item: { id: 'b1', at: 1, type: 'chat', text: '你好', author: { id: 'b', name: 'b', role: 'bot' } },
                });
                emit({ type: 'run.finished', runId: 'r', reason: 'done', usage: { inputTokens: 1, outputTokens: 2 } });
            }, 0);
            return () => {};
        });
        const events = await collectAll(runAgui({ runtime, input: runInput(), now: () => NOW }));
        expect(checkStream(events).errors).toEqual([]);
        expect(events[0]?.type).toBe('RUN_STARTED');
        expect(events.at(-1)).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'success' } });
    });

    it('取消（run.finished reason=cancelled）→ RUN_FINISHED outcome=cancelled；adapter 失败 → RUN_ERROR（带非空 message）', async () => {
        const cancelled = await collectAll(
            runAgui({
                runtime: scriptedRuntime((_c, emit) => {
                    setTimeout(() => {
                        emit({ type: 'run.started', runId: 'r', at: NOW });
                        emit({ type: 'run.finished', runId: 'r', reason: 'cancelled' });
                    }, 0);
                    return () => {};
                }),
                input: runInput(),
                now: () => NOW,
            }),
        );
        expect(checkStream(cancelled).errors).toEqual([]);
        expect(cancelled.at(-1)).toMatchObject({ type: 'RUN_FINISHED', outcome: { type: 'cancelled' } });

        const failed = await collectAll(
            runAgui({
                runtime: scriptedRuntime((_c, emit) => {
                    setTimeout(() => {
                        emit({ type: 'run.started', runId: 'r', at: NOW });
                        emit({ type: 'run.failed', runId: 'r', message: '模型挂了' });
                    }, 0);
                    return () => {};
                }),
                input: runInput(),
                now: () => NOW,
            }),
        );
        expect(checkStream(failed).errors).toEqual([]);
        expect(failed.at(-1)).toMatchObject({ type: 'RUN_ERROR', message: '模型挂了' });
    });

    it('命令流（state.patch，无 user.message）→ STARTED → STATE_SNAPSHOT → RUN_FINISHED(reason=command)：零违规', async () => {
        const events = await collectAll(
            runAgui({
                runtime: scriptedRuntime((command, emit) => {
                    if (command.type === 'state.patch') {
                        setTimeout(() => emit({ type: 'state', state: { city: 'NYC' } }), 0);
                    }
                    return () => {};
                }),
                input: runInput({ messages: [], state: { city: 'NYC' } }),
                now: () => NOW,
            }),
        );
        expect(checkStream(events).errors).toEqual([]);
        expect(events.map((event) => event.type)).toEqual(['RUN_STARTED', 'STATE_SNAPSHOT', 'RUN_FINISHED']);
        expect(events.at(-1)).toMatchObject({ type: 'RUN_FINISHED', metadata: { diy: { reason: 'command' } } });
    });

    it('截断（signal abort 中途取消）：没有 RUN_FINISHED/RUN_ERROR（不伪造 outcome），checkStream(truncated) 零违规', async () => {
        const ac = new AbortController();
        const gen = runAgui({
            runtime: scriptedRuntime((_c, emit) => {
                setTimeout(() => {
                    emit({ type: 'run.started', runId: 'r', at: NOW });
                    emit({ type: 'text.delta', runId: 'r', delta: '半截' });
                }, 0);
                // 不 complete：模拟后端还在跑
                return () => {};
            }),
            input: runInput(),
            signal: ac.signal,
            now: () => NOW,
        });
        const events: AguiEvent[] = [];
        const pump = (async () => {
            for await (const event of gen) {
                events.push(event);
                if (event.type === 'TEXT_MESSAGE_CONTENT') ac.abort();
            }
        })();
        await pump;
        expect(events.some((event) => event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR')).toBe(false);
        expect(events[0]?.type).toBe('RUN_STARTED');
        expect(checkStream(events, { truncated: true }).errors).toEqual([]);
    });

    it('入站坏输入：在 RUN_STARTED 之前拒（parse 失败，没有任何事件）；终态后的投影事件被丢弃', () => {
        expect(parseRunAgentInput({ threadId: '', runId: 'r', messages: [] }).ok).toBe(false);
        expect(parseRunAgentInput({ threadId: 't', runId: '', messages: [] }).ok).toBe(false);
        expect(parseRunAgentInput({ threadId: 't', runId: 'r', messages: 'no' }).ok).toBe(false);

        const projector = createAguiProjector({ threadId: 't', runId: 'r', now: () => NOW });
        projector.project({ type: 'run.started', runId: 'r', at: NOW });
        projector.project({ type: 'run.finished', runId: 'r', reason: 'done' });
        expect(projector.project({ type: 'text.delta', runId: 'r', delta: '迟到' })).toEqual([]);
    });

    it('同一条流里第二个 run 必须先关旧 run（我们每条流只开一个 run：不会出现未关就再 STARTED）', async () => {
        const events = await collectAll(
            runAgui({
                runtime: scriptedRuntime((_c, emit) => {
                    setTimeout(() => {
                        emit({ type: 'run.started', runId: 'a', at: NOW });
                        emit({ type: 'text.delta', runId: 'a', delta: '1' });
                        emit({ type: 'run.finished', runId: 'a', reason: 'done' });
                        emit({ type: 'run.started', runId: 'b', at: NOW }); // run.started 只能一次（之后忽略）
                        emit({ type: 'text.delta', runId: 'b', delta: '2' });
                    }, 0);
                    return () => {};
                }),
                input: runInput(),
                now: () => NOW,
            }),
        );
        // 我们的投影器 finished 后不再投影（第二个 run 被丢，流在第一个 RUN_FINISHED 处关闭）→ 合规
        expect(checkStream(events).errors).toEqual([]);
        expect(events.filter((event) => event.type === 'RUN_STARTED')).toHaveLength(1);
        expect(events.at(-1)?.type).toBe('RUN_FINISHED');
    });
});

/** 小工具：拿一个稳定数字给 runId（避免测试里写死时间） */
function now(): number {
    return NOW;
}
