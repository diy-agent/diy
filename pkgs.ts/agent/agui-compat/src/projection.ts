// projection.ts —— diy 的 AgentEvent → AG-UI 1.0 事件投影（单向，有状态）。
//
// 投影的是**同一条事件流**（agent-runtime 的 `AgentEvent`）—— 内部协议不改，只在出口多一份 AG-UI 形状：
//   · 主线（有标准槽位）：文本 / 推理 / 工具调用 / 状态 / run 生命周期 → AG-UI 标准事件；
//   · diy 特有（无标准槽位）：progress / context.usage / turn.usage / model.changed / skill.loaded /
//     context.changed / notice / ask → `CUSTOM`（name 前缀 `diy.`），不丢语义；
//   · 重复物直接丢：`item`（chat / tool / reasoning）已经由 text / tool / reasoning 事件表达过。
//
// 规范要点（spec/1.0）：
//   · 一条流的第一条必须是 RUN_STARTED（run.started 之前 diy 还会发 user 的 item）→ 先缓冲，RUN_STARTED 后再补发；
//   · TEXT_MESSAGE_* / REASONING_* 必须 START → CONTENT → END 配对（切换块 / run 结束前先补 END）；
//   · run.finished → RUN_FINISHED（带 outcome；diy 的 reason/cost 放进 metadata.diy）。

import type { AgentEvent, AgentUsage } from '@diy-agent/agent-protocol';

import type {
    AguiActivitySnapshotEvent,
    AguiCustomEvent,
    AguiEvent,
    AguiTokenUsage,
    AguiToolCallResultEvent,
} from './agui-types';

export interface AguiProjectorOptions {
    threadId: string;
    /** RUN_STARTED / RUN_FINISHED 用的 runId（缺省 = run.started 事件里的 runId，即 diy 内部 runId） */
    runId?: string;
    /** 生成 messageId 的前缀（缺省 = runId） */
    idPrefix?: string;
    now?: () => number;
}

export interface AguiProjector {
    /** 一条 diy 事件 → 0..n 条 AG-UI 事件 */
    project(event: AgentEvent): AguiEvent[];
    /**
     * 强制开流（没有 `run.started` 的命令流：compact / model.set / skill.load …）：
     * 用请求的 runId 发 RUN_STARTED，并冲出之前缓冲的事件。
     * 规范：一条流的第一条必须是 RUN_STARTED —— 命令流也照这条走（命令 = 一条没有正文的短 run）。
     */
    begin(): AguiEvent[];
    /** 命令流收尾（没有 `run.finished` 事件）：补未闭合块的 END + 合成一条 RUN_FINISHED(success) */
    finishCommand(): AguiEvent[];
    /** 流被截断（没有收到 run.finished 就断了）：只补未闭合块的 END —— **不伪造 RUN_FINISHED**（spec：截断的 run 无 outcome） */
    close(): AguiEvent[];
    /** 是否已经发过 RUN_STARTED */
    readonly started: boolean;
    /** 是否已终态（RUN_FINISHED / RUN_ERROR 发过） */
    readonly finished: boolean;
    /** 实际用的 runId（RUN_STARTED 发出去的那个） */
    readonly runId?: string;
}

/** 任意值 → 字符串（工具结果 / 逻辑内容的承载；循环引用兜底） */
export function stringifyValue(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value ?? null) ?? 'null';
    } catch {
        return String(value);
    }
}

function usageOf(usage: AgentUsage | undefined): AguiTokenUsage[] | undefined {
    if (usage === undefined) return undefined;
    const item: AguiTokenUsage = {};
    if (usage.inputTokens !== undefined) item.inputTokens = usage.inputTokens;
    if (usage.outputTokens !== undefined) item.outputTokens = usage.outputTokens;
    if (usage.cacheReadTokens !== undefined) item.cachedInputTokens = usage.cacheReadTokens;
    if (usage.cacheWriteTokens !== undefined) item.cacheWriteInputTokens = usage.cacheWriteTokens;
    if (item.inputTokens !== undefined || item.outputTokens !== undefined) {
        item.totalTokens = (item.inputTokens ?? 0) + (item.outputTokens ?? 0);
    }
    return Object.keys(item).length === 0 ? undefined : [item];
}

export function createAguiProjector(options: AguiProjectorOptions): AguiProjector {
    const now = options.now ?? (() => Date.now());
    const threadId = options.threadId;
    /** run.started 之前收到的事件（先攒着，RUN_STARTED 之后再投影） */
    const pending: AgentEvent[] = [];
    let started = false;
    let finished = false;
    let closed = false;
    let runId: string | undefined = options.runId;
    let openText: string | undefined;
    let openReasoning: string | undefined;
    let seq = 0;

    const nextMessageId = (kind: string): string => {
        seq += 1;
        return `${options.idPrefix ?? runId ?? 'msg'}:${kind}:${String(seq)}`;
    };

    const closeOpen = (): AguiEvent[] => {
        const out: AguiEvent[] = [];
        if (openText !== undefined) {
            out.push({ type: 'TEXT_MESSAGE_END', messageId: openText, timestamp: now() });
            openText = undefined;
        }
        if (openReasoning !== undefined) {
            out.push({ type: 'REASONING_MESSAGE_END', messageId: openReasoning, timestamp: now() });
            out.push({ type: 'REASONING_END', messageId: openReasoning, timestamp: now() });
            openReasoning = undefined;
        }
        return out;
    };

    const custom = (name: string, value: unknown): AguiCustomEvent => ({
        type: 'CUSTOM',
        name: `diy.${name}`,
        value,
        timestamp: now(),
    });

    const projectOne = (event: AgentEvent): AguiEvent[] => {
        switch (event.type) {
            case 'run.started':
                // 只有 run.started 会打开 STARTED（由外层 project() 处理）
                return [];
            case 'text.delta': {
                const out: AguiEvent[] = [];
                if (openReasoning !== undefined) out.push(...closeOpen());
                if (openText === undefined) {
                    openText = nextMessageId('text');
                    out.push({ type: 'TEXT_MESSAGE_START', messageId: openText, role: 'assistant', timestamp: now() });
                }
                out.push({ type: 'TEXT_MESSAGE_CONTENT', messageId: openText, delta: event.delta, timestamp: now() });
                return out;
            }
            case 'reasoning.delta': {
                const out: AguiEvent[] = [];
                if (openText !== undefined) out.push(...closeOpen());
                if (openReasoning === undefined) {
                    openReasoning = nextMessageId('reasoning');
                    out.push({ type: 'REASONING_START', messageId: openReasoning, timestamp: now() });
                    out.push({
                        type: 'REASONING_MESSAGE_START',
                        messageId: openReasoning,
                        role: 'reasoning',
                        timestamp: now(),
                    });
                }
                out.push({
                    type: 'REASONING_MESSAGE_CONTENT',
                    messageId: openReasoning,
                    delta: event.delta,
                    timestamp: now(),
                });
                return out;
            }
            case 'tool.call':
                return [
                    ...closeOpen(),
                    {
                        type: 'TOOL_CALL_START',
                        toolCallId: event.callId,
                        toolCallName: event.name,
                        timestamp: now(),
                    },
                    {
                        type: 'TOOL_CALL_ARGS',
                        toolCallId: event.callId,
                        delta: stringifyValue(event.input),
                        timestamp: now(),
                    },
                    { type: 'TOOL_CALL_END', toolCallId: event.callId, timestamp: now() },
                ];
            case 'tool.result': {
                const result: AguiToolCallResultEvent = {
                    type: 'TOOL_CALL_RESULT',
                    messageId: `${event.callId}:result`,
                    toolCallId: event.callId,
                    content: stringifyValue(event.output),
                    role: 'tool',
                    timestamp: now(),
                };
                if (event.isError === true) result.metadata = { diy: { isError: true } };
                return [result];
            }
            case 'ask':
                return [...closeOpen(), custom('ask', event.ask)];
            case 'state':
                return [{ type: 'STATE_SNAPSHOT', snapshot: event.state, timestamp: now() }];
            case 'notice':
                return [custom('notice', { kind: event.kind, text: event.text })];
            case 'context.usage':
                return [
                    custom('context.usage', {
                        ...(event.runId === '' ? {} : { runId: event.runId }),
                        ...(event.tokens === undefined ? {} : { tokens: event.tokens }),
                        ...(event.windowTokens === undefined ? {} : { windowTokens: event.windowTokens }),
                    }),
                ];
            case 'progress':
                return [custom('progress', { ...event })];
            case 'turn.usage':
                return [
                    custom('turn.usage', {
                        ...(event.step === undefined ? {} : { step: event.step }),
                        ...(event.modelKey === undefined ? {} : { modelKey: event.modelKey }),
                        usage: event.usage,
                        ...(event.cost === undefined ? {} : { cost: event.cost }),
                        ...(event.running === undefined ? {} : { running: event.running }),
                    }),
                ];
            case 'model.changed':
                return [custom('model.changed', event.model)];
            case 'skill.loaded':
                return [
                    custom('skill.loaded', {
                        name: event.name,
                        ...(event.skill === undefined ? {} : { skill: event.skill }),
                        ...(event.error === undefined ? {} : { error: event.error }),
                    }),
                ];
            case 'context.changed':
                return [custom('context.changed', event.context)];
            case 'item': {
                const item = event.item;
                if (item.type === 'a2ui') {
                    const activity: AguiActivitySnapshotEvent = {
                        type: 'ACTIVITY_SNAPSHOT',
                        messageId: item.id,
                        activityType: 'a2ui',
                        content: {
                            ...(item.text === undefined ? {} : { text: item.text }),
                            ...item.data,
                        },
                        replace: true,
                        timestamp: now(),
                    };
                    return [activity];
                }
                // tool / reasoning 条目是 tool.call / reasoning.delta 事件的落盘投影（重复）→ 不重发
                if (item.type === 'tool' || item.type === 'reasoning') return [];
                // chat 条目（user 回显 / bot 最终消息）落定前先闭合正在流的文本块（TEXT_MESSAGE_END 在条目之前，
                // 否则标准客户端会先看到「消息条目」再看到它的 END，顺序反直觉）
                if (item.type === 'chat') return [...closeOpen(), custom('item', item)];
                // 其余条目（step / error / compact / ask …）AG-UI 没有槽位，但 diy 的 UI 靠它们落定时间线 → CUSTOM
                // diy.item 原样带走；标准客户端忽略即可。注意 step 条目可能在流式文本中间到，不 closeOpen（不拆文本块）
                return [custom('item', item)];
            }
            case 'run.finished': {
                finished = true;
                const outcome =
                    event.reason === 'cancelled' ? ({ type: 'cancelled' } as const) : ({ type: 'success' } as const);
                const usage = usageOf(event.usage);
                return [
                    ...closeOpen(),
                    {
                        type: 'RUN_FINISHED',
                        threadId,
                        runId: runId ?? event.runId,
                        outcome,
                        ...(usage === undefined ? {} : { usage }),
                        timestamp: now(),
                        metadata: {
                            diy: {
                                reason: event.reason,
                                ...(event.cost === undefined ? {} : { cost: event.cost }),
                            },
                        },
                    },
                ];
            }
            case 'run.failed': {
                finished = true;
                return [
                    ...closeOpen(),
                    {
                        type: 'RUN_ERROR',
                        message: event.message,
                        timestamp: now(),
                        metadata: { diy: { runId: event.runId } },
                    },
                ];
            }
            default:
                // 协议以后加的新事件：不丢，走 CUSTOM
                return [custom('event', event)];
        }
    };

    const startRun = (withRunId: string | undefined): AguiEvent[] => {
        started = true;
        runId = options.runId ?? withRunId;
        const out: AguiEvent[] = [
            { type: 'RUN_STARTED', threadId, runId: runId ?? '', timestamp: now() },
        ];
        for (const buffered of pending.splice(0)) out.push(...projectOne(buffered));
        return out;
    };

    return {
        project(event) {
            if (finished || closed) return [];
            if (!started) {
                if (event.type !== 'run.started') {
                    pending.push(event);
                    return [];
                }
                return startRun(event.runId);
            }
            return projectOne(event);
        },
        begin() {
            if (started || finished || closed) return [];
            return startRun(undefined);
        },
        finishCommand() {
            if (finished || closed) return [];
            finished = true;
            return [
                ...closeOpen(),
                {
                    type: 'RUN_FINISHED',
                    threadId,
                    runId: runId ?? options.runId ?? '',
                    outcome: { type: 'success' },
                    timestamp: now(),
                    metadata: { diy: { reason: 'command' } },
                },
            ];
        },
        close() {
            if (finished || closed) return [];
            closed = true;
            return closeOpen();
        },
        get started() {
            return started;
        },
        get finished() {
            return finished;
        },
        get runId() {
            return runId;
        },
    };
}
