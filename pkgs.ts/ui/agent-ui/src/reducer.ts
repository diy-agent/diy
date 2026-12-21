// reducer.ts —— 会话状态的无框架归约（纯函数，便于单测；Provider 用它消费 AgentEvent）。
//
// 状态只装「通用」的东西：items（时间线，含 chat / reasoning / tool / ask / notice）/ running /
// state（共享状态）/ streaming（未落定的文本）/ asks（还在等的提问）。域字段在 item.data 里，归约不解释。
//
// 归约规则（与事件一一对应）：
//   · reasoning.delta  → items 里 `reasoning-<runId>` 条目（text 累积；跑完 status=done）
//   · tool.call / tool.result → items 里 `tool-<callId>` 条目（status running → done/error；data 带 name/input/output）
//   · ask              → items 里 `ask-<askId>` 条目（status pending）+ asks 列表（待回答）
//   · notice           → items 里一条 notice 条目
//   · context.usage    → contextUsage 字段（最后一步上下文占用 / 窗口大小）
//   · text.delta       → streaming 字段（落定的文本由 runtime 发 item(bot)）

import type {
    AgentAskAnswer,
    AgentAskRequest,
    AgentEvent,
    AgentItem,
    AgentContextState,
    AgentModelState,
    AgentProgressStage,
    AgentSkillInfo,
    AgentSnapshot,
    AgentStepInfo,
    AgentUsage,
} from '@diy-agent/agent-protocol';

/** 上下文占用（context.usage 事件归约；还没收到过就 undefined） */
export interface ContextUsage {
    tokens?: number;
    windowTokens?: number;
}

/** 轮内进展事实（progress 事件归约；结构与 chat-core 的 BotProgress 兼容，at = 客户端收到时刻） */
export interface LiveProgress {
    awaiting: string;
    step?: number;
    toolStartedAt?: number;
    idleMs: number;
    alive: boolean;
    stage: AgentProgressStage;
    at: number;
}

/** 轮内实时用量（turn.usage 事件归约；run 结束清掉） */
export interface LiveTurn {
    startedAt?: number;
    usage?: AgentUsage;
    cost?: number;
    modelKey?: string;
}

export interface ConversationState {
    threadId: string;
    /** 已分配的最大 seq（归约自产条目的号；item 事件自带的 seq 不重复发） */
    seq: number;
    items: readonly AgentItem[];
    running: boolean;
    state?: Record<string, unknown>;
    /** 流式中的文本（text.delta 累积；run.finished / item(bot) 落定后清掉） */
    streaming?: string;
    /** 还在等回答的提问（ask 事件并入；answerAsk 后移除） */
    asks: readonly AgentAskRequest[];
    /** 上下文占用（context.usage 事件；压缩面板用） */
    contextUsage?: ContextUsage;
    /** 当前模型配置（快照 / model.changed 事件；模型选择器用） */
    model?: AgentModelState;
    /** 可用技能清单（快照；技能列表 / 引用用） */
    skills?: readonly AgentSkillInfo[];
    /** 结构化上下文（vars / mounts；快照 / context.changed 事件） */
    context?: AgentContextState;
    /** 轮内进展（progress 事件；ephemeral，run 结束清掉） */
    progress?: LiveProgress;
    /** 轮内实时用量（turn.usage 事件；ephemeral，run 结束清掉） */
    liveTurn?: LiveTurn;
}

export function emptyConversation(threadId: string): ConversationState {
    return { threadId, seq: 0, items: [], running: false, asks: [] };
}

/** 从最后一条 step 明细还原上下文占用（刷新后 context.usage 事件不重放，靠它恢复） */
function contextUsageFromSnapshot(snapshot: AgentSnapshot): ContextUsage | undefined {
    for (let i = snapshot.items.length - 1; i >= 0; i -= 1) {
        const item = snapshot.items[i]!;
        if (item.type !== 'step') continue;
        const info = item.data?.['stepInfo'] as AgentStepInfo | undefined;
        const tokens = info?.usage?.inputTokens;
        if (typeof tokens !== 'number') continue;
        const modelKey = info?.modelKey || snapshot.model?.modelKey || snapshot.model?.defaultModelKey;
        const windowTokens = snapshot.model?.options?.find((option) => option.modelKey === modelKey)?.contextWindow;
        return { tokens, ...(windowTokens === undefined ? {} : { windowTokens }) };
    }
    return undefined;
}

export function fromSnapshot(snapshot: AgentSnapshot): ConversationState {
    const contextUsage = contextUsageFromSnapshot(snapshot);
    return {
        threadId: snapshot.threadId,
        seq: snapshot.seq,
        items: [...snapshot.items],
        running: snapshot.running === true,
        ...(snapshot.state === undefined ? {} : { state: snapshot.state }),
        asks: [...(snapshot.asks ?? [])],
        ...(snapshot.model === undefined ? {} : { model: snapshot.model }),
        ...(snapshot.skills === undefined ? {} : { skills: snapshot.skills }),
        ...(snapshot.context === undefined ? {} : { context: snapshot.context }),
        ...(contextUsage === undefined ? {} : { contextUsage }),
    };
}

function upsertItem(items: readonly AgentItem[], item: AgentItem): AgentItem[] {
    const index = items.findIndex((existing) => existing.id === item.id);
    return index >= 0 ? items.map((existing, i) => (i === index ? item : existing)) : [...items, item];
}

/** 一条事件 → 新状态（未知事件原样返回：向前兼容） */
export function applyAgentEvent(state: ConversationState, event: AgentEvent): ConversationState {
    switch (event.type) {
        case 'item': {
            const seq = Math.max(state.seq, event.item.seq ?? 0);
            return { ...state, items: upsertItem(state.items, event.item), seq };
        }
        case 'run.started':
            return {
                ...state,
                running: true,
                streaming: '',
                liveTurn: { startedAt: event.at ?? Date.now() },
            };
        case 'text.delta':
            return { ...state, streaming: `${state.streaming ?? ''}${event.delta}` };
        case 'reasoning.delta': {
            const id = `reasoning-${event.runId}`;
            const existing = state.items.find((item) => item.id === id);
            const text = `${typeof existing?.text === 'string' ? existing.text : ''}${event.delta}`;
            if (existing !== undefined) {
                return { ...state, items: upsertItem(state.items, { ...existing, text }) };
            }
            const seq = state.seq + 1;
            const item: AgentItem = { id, seq, at: Date.now(), type: 'reasoning', status: 'streaming', text };
            return { ...state, seq, items: upsertItem(state.items, item) };
        }
        case 'tool.call': {
            const id = `tool-${event.callId}`;
            const existing = state.items.find((item) => item.id === id);
            if (existing !== undefined) {
                return {
                    ...state,
                    items: upsertItem(state.items, {
                        ...existing,
                        status: 'streaming',
                        data: { ...existing.data, callId: event.callId, name: event.name, input: event.input },
                    }),
                };
            }
            const seq = state.seq + 1;
            const item: AgentItem = {
                id,
                seq,
                at: Date.now(),
                type: 'tool',
                status: 'streaming',
                data: { callId: event.callId, name: event.name, input: event.input },
            };
            return { ...state, seq, items: upsertItem(state.items, item) };
        }
        case 'tool.result': {
            const id = `tool-${event.callId}`;
            const status = event.isError === true ? 'failed' : 'done';
            const existing = state.items.find((item) => item.id === id);
            if (existing !== undefined) {
                return {
                    ...state,
                    items: upsertItem(state.items, {
                        ...existing,
                        status,
                        data: {
                            ...existing.data,
                            callId: event.callId,
                            output: event.output,
                            ...(event.isError === true ? { isError: true } : {}),
                        },
                    }),
                };
            }
            const seq = state.seq + 1;
            const item: AgentItem = {
                id,
                seq,
                at: Date.now(),
                type: 'tool',
                status,
                data: {
                    callId: event.callId,
                    output: event.output,
                    ...(event.isError === true ? { isError: true } : {}),
                },
            };
            return { ...state, seq, items: upsertItem(state.items, item) };
        }
        case 'ask': {
            const id = `ask-${event.ask.id}`;
            const existing = state.items.find((item) => item.id === id);
            const seq = existing === undefined ? state.seq + 1 : state.seq;
            const item: AgentItem = {
                ...existing,
                id,
                seq: existing?.seq ?? seq,
                at: existing?.at ?? Date.now(),
                type: 'ask',
                status: 'pending',
                data: { ...existing?.data, ask: event.ask },
            };
            const asks = state.asks.some((ask) => ask.id === event.ask.id)
                ? state.asks.map((ask) => (ask.id === event.ask.id ? event.ask : ask))
                : [...state.asks, event.ask];
            return { ...state, seq, items: upsertItem(state.items, item), asks };
        }
        case 'notice': {
            const seq = state.seq + 1;
            const item: AgentItem = {
                id: `notice-${seq}`,
                seq,
                at: Date.now(),
                type: 'notice',
                text: event.text,
                data: { kind: event.kind },
            };
            return { ...state, seq, items: [...state.items, item] };
        }
        case 'run.finished': {
            const { streaming: _streaming, progress: _progress, liveTurn: _liveTurn, ...rest } = state;
            const reasoningId = `reasoning-${event.runId}`;
            const items = state.items.map((item) =>
                item.id === reasoningId && item.status === 'streaming' ? { ...item, status: 'done' as const } : item,
            );
            return { ...rest, items, running: false };
        }
        case 'run.failed': {
            // 失败要看得见：runtime 落 error 条目时 id 就是 error-<runId>（走 item 事件先知）；
            // 没有那条（旧 runtime / 传输层报错）就由归约补一条 —— 同一 id 幂等，不重复。
            const { streaming: _streaming, progress: _progress, liveTurn: _liveTurn, ...rest } = state;
            const reasoningId = `reasoning-${event.runId}`;
            const items = state.items.map((item) =>
                item.id === reasoningId && item.status === 'streaming' ? { ...item, status: 'done' as const } : item,
            );
            const errorId = `error-${event.runId === '' ? 'stream' : event.runId}`;
            const exists = items.some((item) => item.id === errorId);
            if (exists || event.message.trim() === '') return { ...rest, items, running: false };
            const seq = state.seq + 1;
            const errorItem: AgentItem = {
                id: errorId,
                seq,
                at: Date.now(),
                type: 'error',
                status: 'failed',
                text: event.message,
                data: { runId: event.runId },
            };
            return { ...rest, seq, items: [...items, errorItem], running: false };
        }
        case 'progress': {
            const step = event.step;
            return {
                ...state,
                progress: {
                    awaiting: event.awaiting,
                    ...(step === undefined ? {} : { step }),
                    ...(event.toolStartedAt === undefined ? {} : { toolStartedAt: event.toolStartedAt }),
                    idleMs: event.idleMs,
                    alive: event.alive,
                    stage: event.stage ?? 'quiet',
                    at: Date.now(),
                },
            };
        }
        case 'turn.usage': {
            const prev = state.liveTurn;
            const usage = event.running?.usage ?? event.usage;
            const cost = event.running?.cost ?? event.cost ?? prev?.cost;
            return {
                ...state,
                liveTurn: {
                    ...(prev?.startedAt === undefined ? {} : { startedAt: prev.startedAt }),
                    ...(prev?.modelKey === undefined && event.modelKey === undefined
                        ? {}
                        : { modelKey: event.modelKey ?? prev?.modelKey }),
                    usage: {
                        ...(usage.inputTokens === undefined ? {} : { inputTokens: usage.inputTokens }),
                        ...(usage.outputTokens === undefined ? {} : { outputTokens: usage.outputTokens }),
                        ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
                        ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
                    },
                    ...(cost === undefined ? {} : { cost }),
                },
            };
        }
        case 'context.usage': {
            const prev = state.contextUsage;
            const tokens = event.tokens ?? prev?.tokens;
            const windowTokens = event.windowTokens ?? prev?.windowTokens;
            return {
                ...state,
                contextUsage: {
                    ...(tokens === undefined ? {} : { tokens }),
                    ...(windowTokens === undefined ? {} : { windowTokens }),
                },
            };
        }
        case 'model.changed':
            return { ...state, model: event.model };
        case 'context.changed':
            return { ...state, context: event.context };
        case 'state':
            return { ...state, state: event.state };
        default:
            return state;
    }
}

/** 本地把一条 ask 标成已回答（Provider 在 ask.answer 成功后调；不等服务端回事件） */
export function applyLocalAskAnswer(
    state: ConversationState,
    askId: string,
    answer: AgentAskAnswer,
): ConversationState {
    const id = `ask-${askId}`;
    const items = state.items.map((item) =>
        item.id === id ? { ...item, status: 'done' as const, data: { ...item.data, answer } } : item,
    );
    return { ...state, items, asks: state.asks.filter((ask) => ask.id !== askId) };
}

/** 执行视图：从 items 里取 step 明细（type === 'step' 的 data.stepInfo），按 step 升序 */
export function stepsOf(items: readonly AgentItem[]): AgentStepInfo[] {
    const steps: AgentStepInfo[] = [];
    for (const item of items) {
        if (item.type !== 'step') continue;
        const info = item.data?.['stepInfo'] as AgentStepInfo | undefined;
        if (info !== undefined && typeof info.step === 'number') steps.push(info);
    }
    return steps.sort((a, b) => a.step - b.step);
}
