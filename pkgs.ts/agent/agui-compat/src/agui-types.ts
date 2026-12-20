// agui-types.ts —— AG-UI 1.0 wire 类型子集（与 ag-ui-protocol/ag-ui 的 spec/1.0/schema.json 对齐）。
//
// 只声明本兼容层**实际要发/要收**的东西：字段名、必填项都照 schema 抄；
// 没声明的（interrupt/resume 细节、protobuf 绑定等）留给后续接入 `@ag-ui/core` 时补。
// 时间戳：schema 的 BaseEvent.timestamp 是毫秒 epoch（SDK 实践值）。

/** 本兼容层说的协议版本（RunAgentInput.protocolVersion） */
export const AGUI_PROTOCOL_VERSION = '1.0';

/** 事件公共字段（BaseEvent） */
export interface AguiEventBase {
    /** 毫秒 epoch（schema：integer，SDK 实践用毫秒） */
    timestamp?: number;
    /** 开放元数据；本兼容层用 `metadata.diy` 放 diy 特有的补充信息 */
    metadata?: Record<string, unknown>;
}

export interface AguiRunStartedEvent extends AguiEventBase {
    type: 'RUN_STARTED';
    threadId: string;
    runId: string;
}

export interface AguiTokenUsage {
    provider?: string;
    model?: string;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
    cachedInputTokens?: number;
    cacheWriteInputTokens?: number;
}

export type AguiRunFinishedOutcome =
    | { type: 'success'; pendingToolCallIds?: string[] }
    | { type: 'cancelled' }
    | { type: 'interrupt'; interrupts: unknown[] };

export interface AguiRunFinishedEvent extends AguiEventBase {
    type: 'RUN_FINISHED';
    threadId: string;
    runId: string;
    outcome?: AguiRunFinishedOutcome;
    usage?: AguiTokenUsage[];
}

export interface AguiRunErrorEvent extends AguiEventBase {
    type: 'RUN_ERROR';
    message: string;
    code?: string;
}

export interface AguiTextMessageStartEvent extends AguiEventBase {
    type: 'TEXT_MESSAGE_START';
    messageId: string;
    role?: 'assistant' | 'developer' | 'system' | 'user';
}

export interface AguiTextMessageContentEvent extends AguiEventBase {
    type: 'TEXT_MESSAGE_CONTENT';
    messageId: string;
    delta: string;
}

export interface AguiTextMessageEndEvent extends AguiEventBase {
    type: 'TEXT_MESSAGE_END';
    messageId: string;
}

export interface AguiToolCallStartEvent extends AguiEventBase {
    type: 'TOOL_CALL_START';
    toolCallId: string;
    toolCallName: string;
    parentMessageId?: string;
}

export interface AguiToolCallArgsEvent extends AguiEventBase {
    type: 'TOOL_CALL_ARGS';
    toolCallId: string;
    delta: string;
}

export interface AguiToolCallEndEvent extends AguiEventBase {
    type: 'TOOL_CALL_END';
    toolCallId: string;
}

export interface AguiToolCallResultEvent extends AguiEventBase {
    type: 'TOOL_CALL_RESULT';
    messageId: string;
    toolCallId: string;
    content: string;
    role?: 'tool';
}

export interface AguiStateSnapshotEvent extends AguiEventBase {
    type: 'STATE_SNAPSHOT';
    snapshot: unknown;
}

export interface AguiActivitySnapshotEvent extends AguiEventBase {
    type: 'ACTIVITY_SNAPSHOT';
    messageId: string;
    activityType: string;
    content: Record<string, unknown>;
    replace?: boolean;
}

export interface AguiReasoningStartEvent extends AguiEventBase {
    type: 'REASONING_START';
    messageId: string;
}

export interface AguiReasoningMessageStartEvent extends AguiEventBase {
    type: 'REASONING_MESSAGE_START';
    messageId: string;
    role: 'reasoning';
}

export interface AguiReasoningMessageContentEvent extends AguiEventBase {
    type: 'REASONING_MESSAGE_CONTENT';
    messageId: string;
    delta: string;
}

export interface AguiReasoningMessageEndEvent extends AguiEventBase {
    type: 'REASONING_MESSAGE_END';
    messageId: string;
}

export interface AguiReasoningEndEvent extends AguiEventBase {
    type: 'REASONING_END';
    messageId: string;
}

export interface AguiCustomEvent extends AguiEventBase {
    type: 'CUSTOM';
    name: string;
    value: unknown;
}

export type AguiEvent =
    | AguiRunStartedEvent
    | AguiRunFinishedEvent
    | AguiRunErrorEvent
    | AguiTextMessageStartEvent
    | AguiTextMessageContentEvent
    | AguiTextMessageEndEvent
    | AguiToolCallStartEvent
    | AguiToolCallArgsEvent
    | AguiToolCallEndEvent
    | AguiToolCallResultEvent
    | AguiStateSnapshotEvent
    | AguiActivitySnapshotEvent
    | AguiReasoningStartEvent
    | AguiReasoningMessageStartEvent
    | AguiReasoningMessageContentEvent
    | AguiReasoningMessageEndEvent
    | AguiReasoningEndEvent
    | AguiCustomEvent;

// ── 入站：RunAgentInput（客户端 → agent）─────────────────────────

/** AG-UI 消息子集（本兼容层只读 user 文本；其余原样忽略） */
export interface AguiMessage {
    id: string;
    role: string;
    content?: unknown;
    toolCalls?: unknown[];
    toolCallId?: string;
}

/** POST /agui 的请求体（RunAgentInput；只有 threadId / runId / messages 必填） */
export interface AguiRunAgentInput {
    threadId: string;
    runId: string;
    protocolVersion?: string;
    parentRunId?: string;
    state?: unknown;
    messages: AguiMessage[];
    tools?: unknown[];
    context?: unknown[];
    forwardedProps?: Record<string, unknown>;
    resume?: unknown[];
}
