// reverse.ts —— AG-UI 事件 → diy 的 AgentEvent（**反向投影**，有状态）。
//
// 给谁用：diy 自己的客户端（agent-ui 认的是 AgentEvent）。AG-UI 1.0 标准槽位（文本 / 推理 /
// 工具调用 / 状态 / run 生命周期）翻回 diy 的对应事件；diy 特有语义我们在出口放进了
// `CUSTOM diy.<name>`，这里按同一张表翻回来 —— 与 `./projection` 是同一份映射的逆向。
//
// 规范只允许「它自己」的消费者看得到的东西：标准客户端收到 `CUSTOM diy.*` 直接忽略即可；
// 反向投影是 diy 客户端专有的（它知道 `diy.*` 这些自定义名的含义）。

import type { AgentEvent, AgentItem, AgentModelState, AgentUsage } from '@diy-agent/agent-protocol';

import type { AguiEvent, AguiTokenUsage } from './agui-types';

export interface AguiReverseOptions {
    /** 缺省 runId（RUN_STARTED 之前的事件用；缺省 = ''） */
    runId?: string;
    now?: () => number;
}

export interface AguiReverseProjector {
    /** 一条 AG-UI 事件 → 0..n 条 diy AgentEvent */
    project(event: AguiEvent): AgentEvent[];
    /** 是否见过终态事件（RUN_FINISHED / RUN_ERROR） */
    readonly finished: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 工具调用的参数字符串 → 原值（能 JSON.parse 就用 parse 结果；否则保留原文） */
function parseArgs(delta: string): unknown {
    try {
        return JSON.parse(delta) as unknown;
    } catch {
        return delta;
    }
}

/** TOOL_CALL_RESULT.content（字符串）→ diy 的 output 原值 */
function parseContent(content: string): unknown {
    return parseArgs(content);
}

/** AG-UI 的 usage 数组 → diy AgentUsage */
function usageOf(usage: readonly AguiTokenUsage[] | undefined): AgentUsage | undefined {
    const first = usage?.[0];
    if (first === undefined) return undefined;
    const out: AgentUsage = {};
    if (first.inputTokens !== undefined) out.inputTokens = first.inputTokens;
    if (first.outputTokens !== undefined) out.outputTokens = first.outputTokens;
    if (first.cachedInputTokens !== undefined) out.cacheReadTokens = first.cachedInputTokens;
    if (first.cacheWriteInputTokens !== undefined) out.cacheWriteTokens = first.cacheWriteInputTokens;
    return Object.keys(out).length === 0 ? undefined : out;
}

export function createAguiReverseProjector(options: AguiReverseOptions = {}): AguiReverseProjector {
    let runId = options.runId ?? '';
    let finished = false;
    /** 工具调用：toolCallId → { name, args }（TOOL_CALL_START → ARGS → END 是三帧合成一条 tool.call） */
    const toolCalls = new Map<string, { name: string; args: string }>();

    const reverseCustom = (name: string, value: unknown, timestamp: number): AgentEvent | undefined => {
        if (!name.startsWith('diy.')) return undefined;
        const sub = name.slice('diy.'.length);
        switch (sub) {
            case 'item':
                return isRecord(value) ? { type: 'item', item: value as unknown as AgentItem } : undefined;
            case 'ask':
                return { type: 'ask', runId, ask: value as never };
            case 'notice':
                if (!isRecord(value)) return undefined;
                return {
                    type: 'notice',
                    kind: typeof value['kind'] === 'string' ? value['kind'] : '',
                    text: typeof value['text'] === 'string' ? value['text'] : '',
                };
            case 'progress':
                // 出口是 `{ ...event }`（已有 type 字段）；原样还原
                return { ...(value as Record<string, unknown>), type: 'progress' } as unknown as AgentEvent;
            case 'turn.usage':
                return { ...(value as Record<string, unknown>), type: 'turn.usage' } as unknown as AgentEvent;
            case 'context.usage':
                if (!isRecord(value)) return undefined;
                return {
                    type: 'context.usage',
                    runId: typeof value['runId'] === 'string' ? value['runId'] : runId,
                    ...(typeof value['tokens'] === 'number' ? { tokens: value['tokens'] } : {}),
                    ...(typeof value['windowTokens'] === 'number' ? { windowTokens: value['windowTokens'] } : {}),
                };
            case 'model.changed':
                return { type: 'model.changed', model: value as AgentModelState };
            case 'skill.loaded':
                if (!isRecord(value)) return undefined;
                return {
                    type: 'skill.loaded',
                    name: typeof value['name'] === 'string' ? value['name'] : '',
                    ...(value['skill'] === undefined ? {} : { skill: value['skill'] as never }),
                    ...(typeof value['error'] === 'string' ? { error: value['error'] } : {}),
                };
            case 'context.changed':
                return { type: 'context.changed', context: value as never };
            case 'event':
                return isRecord(value) ? (value as unknown as AgentEvent) : undefined;
            default:
                void timestamp;
                return undefined;
        }
    };

    return {
        project(event) {
            const timestamp = event.timestamp ?? options.now?.() ?? Date.now();
            switch (event.type) {
                case 'RUN_STARTED':
                    runId = event.runId;
                    return [{ type: 'run.started', runId: event.runId, at: timestamp }];
                case 'TEXT_MESSAGE_CONTENT':
                    return [{ type: 'text.delta', runId, delta: event.delta }];
                case 'TEXT_MESSAGE_START':
                case 'TEXT_MESSAGE_END':
                case 'REASONING_START':
                case 'REASONING_MESSAGE_START':
                case 'REASONING_MESSAGE_END':
                case 'REASONING_END':
                    return [];
                case 'REASONING_MESSAGE_CONTENT':
                    return [{ type: 'reasoning.delta', runId, delta: event.delta }];
                case 'TOOL_CALL_START': {
                    toolCalls.set(event.toolCallId, { name: event.toolCallName, args: '' });
                    return [];
                }
                case 'TOOL_CALL_ARGS': {
                    const call = toolCalls.get(event.toolCallId);
                    if (call !== undefined) call.args += event.delta;
                    return [];
                }
                case 'TOOL_CALL_END': {
                    const call = toolCalls.get(event.toolCallId);
                    if (call === undefined) {
                        // 没见 START（比如半路接上）：至少把 callId 交出去，不丢信息
                        return [{ type: 'tool.call', runId, callId: event.toolCallId, name: '', input: undefined }];
                    }
                    toolCalls.delete(event.toolCallId);
                    return [
                        {
                            type: 'tool.call',
                            runId,
                            callId: event.toolCallId,
                            name: call.name,
                            input: parseArgs(call.args),
                        },
                    ];
                }
                case 'TOOL_CALL_RESULT': {
                    const meta = isRecord(event.metadata) && isRecord(event.metadata['diy']) ? event.metadata['diy'] : undefined;
                    return [
                        {
                            type: 'tool.result',
                            runId,
                            callId: event.toolCallId,
                            output: parseContent(event.content),
                            ...(meta?.['isError'] === true ? { isError: true } : {}),
                        },
                    ];
                }
                case 'STATE_SNAPSHOT':
                    return isRecord(event.snapshot) ? [{ type: 'state', state: event.snapshot }] : [];
                case 'ACTIVITY_SNAPSHOT': {
                    if (event.activityType !== 'a2ui') return [];
                    const { text, ...data } = event.content;
                    const item: AgentItem = {
                        id: event.messageId,
                        at: timestamp,
                        type: 'a2ui',
                        ...(typeof text === 'string' ? { text } : {}),
                        ...(Object.keys(data).length === 0 ? {} : { data }),
                    };
                    return [{ type: 'item', item }];
                }
                case 'CUSTOM': {
                    const reversed = reverseCustom(event.name, event.value, timestamp);
                    return reversed === undefined ? [] : [reversed];
                }
                case 'RUN_FINISHED': {
                    finished = true;
                    runId = event.runId;
                    const meta = isRecord(event.metadata) && isRecord(event.metadata['diy']) ? event.metadata['diy'] : undefined;
                    const reason =
                        typeof meta?.['reason'] === 'string'
                            ? meta['reason']
                            : event.outcome?.type === 'cancelled'
                              ? 'cancelled'
                              : 'done';
                    const usage = usageOf(event.usage);
                    return [
                        {
                            type: 'run.finished',
                            runId: event.runId,
                            reason,
                            ...(usage === undefined ? {} : { usage }),
                            ...(typeof meta?.['cost'] === 'number' ? { cost: meta['cost'] } : {}),
                        },
                    ];
                }
                case 'RUN_ERROR': {
                    finished = true;
                    return [{ type: 'run.failed', runId, message: event.message }];
                }
                default:
                    return [];
            }
        },
        get finished() {
            return finished;
        },
    };
}
