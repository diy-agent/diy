// agent-source.ts —— diy2 entity-chat ↔ 通用 agent 协议（@diy-agent/agent-protocol）的适配层（批 18 / u56）。
//
// 为什么有这一层：主 app（entity-chat）与 demo 要共用**同一份**聊天组件（agent-ui / agent-ui-shadcn 的
// AgentChatWorkspace）。demo 的数据是 agent-protocol 的 AgentItem / AgentSnapshot / AgentEvent；
// diy2 的数据是 @diy-agent/protocol 的 Item + chat-core 的 ConversationState。
//
// 这里做两件事，**不改 diy2 现有页面行为**（纯适配，供后续阶段把聊天面挂到 AgentProvider 上）：
//   ① 映射：`Item → AgentItem`、`ConversationState → AgentSnapshot`、两次快照 → `AgentEvent[]`；
//      域字段（deliveries / receipt / visibility / job / compact / turn 结算…）**原样进 `AgentItem.data`**，不丢。
//   ② 客户端：用这些映射实现 `@diy-agent/agent-client` 的 `AgentClient`（snapshot / post / watch / cancel），
//      数据源是 diy2 的 ConversationStore（依赖经 `Diy2AgentDeps` 注入，单测可换假实现）。

import type { AgentClient, AgentPostInput } from '@diy-agent/agent-client';
import type {
    AgentAskAnswer,
    AgentAskQuestion,
    AgentAskRequest,
    AgentAttachmentRef,
    AgentEvent,
    AgentItem,
    AgentSnapshot,
} from '@diy-agent/agent-protocol';
import type {
    AnsweredAsk,
    AskAnswer,
    AskRequest,
    AttachmentRef,
    ConversationState,
    Item,
} from '@diy-agent/chat-core';

/** 域字段（会话状态里不属于通用协议的那一半）：原样塞进 `AgentSnapshot.state` */
export function domainStateOf(state: ConversationState): Record<string, unknown> {
    return {
        deliveries: state.deliveries,
        asks: state.asks,
        answered: state.answered,
        turns: state.turns,
        speaking: state.speaking,
        progress: state.progress,
        retrying: state.retrying,
        ...(state.truncated === undefined ? {} : { truncated: state.truncated }),
        ...(state.totalItems === undefined ? {} : { totalItems: state.totalItems }),
    };
}

/** `Item` 信封上除了 id/seq/at/status/author 之外的通用字段（进 `data`，供域渲染读） */
function envelopeOf(item: Item): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (item.turn !== undefined) out['turn'] = item.turn;
    if (item.order !== undefined) out['order'] = item.order;
    if (item.source !== undefined) out['source'] = item.source;
    if (item.scope !== undefined) out['scope'] = item.scope;
    if (item.target !== undefined) out['target'] = item.target;
    if (item.origin !== undefined) out['origin'] = item.origin;
    if (item.notify !== undefined) out['notify'] = item.notify;
    return out;
}

/**
 * diy2 的 `Item` → 通用 `AgentItem`。
 *
 * 规则：`text` 取人读的正文（chat / reasoning / notice / error），`data` = 原 data 的全部字段 + 信封
 * 字段 + `turnId`。type / status / author 直接对齐（diy2 的 Author 是 AgentAuthor 的子集）。
 */
export function toAgentItem(item: Item): AgentItem {
    const base: AgentItem = {
        id: item.id,
        seq: item.seq,
        at: item.at,
        type: item.type,
        ...(item.status === undefined ? {} : { status: item.status }),
        ...(item.author === undefined
            ? {}
            : {
                  author: {
                      id: item.author.id,
                      name: item.author.name,
                      role: item.author.role,
                      ...(item.author.color === undefined ? {} : { color: item.author.color }),
                  },
              }),
        data: { ...envelopeOf(item), turnId: item.turnId },
    };
    switch (item.type) {
        case 'chat':
            return {
                ...base,
                text: item.data.text,
                data: {
                    ...(base.data ?? {}),
                    ...(item.data.attachments === undefined ? {} : { attachments: item.data.attachments }),
                    ...(item.data.skills === undefined ? {} : { skills: item.data.skills }),
                },
            };
        case 'reasoning':
            return {
                ...base,
                text: item.data.text,
                data: { ...(base.data ?? {}), chars: item.data.chars, ...(item.data.truncated === undefined ? {} : { truncated: item.data.truncated }) },
            };
        case 'notice': {
            const { text, ...rest } = item.data;
            return {
                ...base,
                text,
                data: { ...(base.data ?? {}), ...rest },
            };
        }
        case 'tool':
            return {
                ...base,
                data: { ...(base.data ?? {}), ...item.data },
            };
        case 'error':
            return {
                ...base,
                text: item.data.message,
                data: { ...(base.data ?? {}), ...item.data },
            };
    }
}

/** diy2 的 `AskRequest` → 通用 `AgentAskRequest`（只留协议字段；allowFreeform/note 仍在 data 原始 ask 里） */
export function toAgentAskRequest(request: AskRequest): AgentAskRequest {
    const questions: AgentAskQuestion[] = request.questions.map((question) => ({
        id: question.id,
        question: question.question,
        kind: question.kind,
        ...(question.options === undefined
            ? {}
            : {
                  options: question.options.map((option) => ({
                      value: option.value,
                      label: option.label,
                      ...(option.description === undefined ? {} : { description: option.description }),
                  })),
              }),
        ...(question.fields === undefined
            ? {}
            : {
                  fields: question.fields.map((field) => ({
                      name: field.name,
                      label: field.label,
                      type: field.type,
                      ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
                      ...(field.required === undefined ? {} : { required: field.required }),
                  })),
              }),
        ...(question.multiple === undefined ? {} : { multiple: question.multiple }),
        ...(question.required === undefined ? {} : { required: question.required }),
    }));
    return { id: request.askId, questions };
}

/** diy2 的 `AskAnswer`（answers 数组）→ 通用的扁平回答 map（values / fields / text） */
export function toAgentAskAnswer(answer: AskAnswer | undefined): AgentAskAnswer | undefined {
    if (answer === undefined) return undefined;
    const out: AgentAskAnswer = {};
    for (const entry of answer.answers) {
        if (entry.values !== undefined) out[entry.id] = entry.values;
        else if (entry.fields !== undefined) out[entry.id] = entry.fields;
        else if (entry.text !== undefined) out[entry.id] = entry.text;
    }
    return out;
}

function askItemOf(request: AskRequest, resolved: AnsweredAsk | undefined): AgentItem {
    const data: Record<string, unknown> = {
        ask: toAgentAskRequest(request),
        // 原始 diy2 AskRequest（diy2 AskCard 要它：allowFreeform/note/翻页等域字段不在通用协议里）
        askRaw: request,
        askId: request.askId,
        ...(request.owner === undefined ? {} : { owner: request.owner }),
        ...(request.toolCallId === undefined ? {} : { toolCallId: request.toolCallId }),
        ...(request.turnId === undefined ? {} : { turnId: request.turnId }),
    };
    if (resolved !== undefined) {
        const answer = toAgentAskAnswer(resolved.answer);
        if (answer !== undefined) data['answer'] = answer;
        if (resolved.cancelled === true) data['cancelled'] = true;
        if (resolved.expired === true) data['expired'] = true;
        if (resolved.reason !== undefined) data['reason'] = resolved.reason;
    }
    return {
        id: `ask-${request.askId}`,
        at: resolved?.at ?? request.at,
        type: 'ask',
        status: resolved === undefined ? 'pending' : 'done',
        data,
    };
}

/** 待答 + 已答的提问 → `type:'ask'` 的 AgentItem（id `ask-<askId>`） */
export function toAgentAskItems(state: ConversationState): AgentItem[] {
    const items: AgentItem[] = [];
    for (const request of state.asks) items.push(askItemOf(request, undefined));
    for (const answered of state.answered) items.push(askItemOf(answered.request, answered));
    return items;
}

/**
 * 把 ask 条目并进时间线：带 `data.turnId` 的插到那一轮最后一条之后（同一轮多条 ask 保持原顺序）；
 * 没有 turnId（或时间线里找不到那一轮）的追加在末尾。
 */
function withAskItems(items: readonly AgentItem[], state: ConversationState): AgentItem[] {
    const out = [...items];
    for (const ask of toAgentAskItems(state)) {
        const turnId = typeof ask.data?.['turnId'] === 'string' ? ask.data['turnId'] : undefined;
        let index = -1;
        if (turnId !== undefined && turnId !== '') {
            for (let i = out.length - 1; i >= 0; i -= 1) {
                if (out[i]?.data?.['turnId'] === turnId) {
                    index = i;
                    break;
                }
            }
        }
        if (index >= 0) out.splice(index + 1, 0, ask);
        else out.push(ask);
    }
    return out;
}

/** `ConversationState` → 通用 `AgentSnapshot`（items 映射含 ask 条目，域状态塞 `state`） */
export function toAgentSnapshot(state: ConversationState, threadId: string): AgentSnapshot {
    return {
        threadId,
        seq: state.seq,
        items: withAskItems(state.items.map(toAgentItem), state),
        running: state.running,
        state: domainStateOf(state),
        ...(state.truncated === undefined ? {} : { truncated: state.truncated }),
        ...(state.totalItems === undefined ? {} : { totalItems: state.totalItems }),
    };
}

function stableJson(value: unknown): string {
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

/**
 * 两次快照（diy2 状态前后各拍一次）→ 一串通用事件（喂给 agent-ui 的 reducer）。
 *
 * 做法是**对账**而不是翻译 diy2 的几十种 StreamEvent：同一 id 的条目变了 / 新出现了就发一条
 * `item`；running 翻边发 `run.started` / `run.finished`；域状态变了发 `state`。
 * reducer 的 `item` 是 upsert 语义，重复 / 乱序都不会破坏状态。
 */
export function diffAgentEvents(prev: AgentSnapshot, next: AgentSnapshot): AgentEvent[] {
    const events: AgentEvent[] = [];
    const prevById = new Map(prev.items.map((item) => [item.id, item] as const));
    for (const item of next.items) {
        const old = prevById.get(item.id);
        if (old === undefined || stableJson(old) !== stableJson(item)) {
            events.push({ type: 'item', item });
        }
    }
    if (!prev.running && next.running) {
        events.push({ type: 'run.started', runId: `diy2-${next.seq}`, at: Date.now() });
    }
    if (prev.running && !next.running) {
        events.push({ type: 'run.finished', runId: `diy2-${next.seq}`, reason: 'done' });
    }
    if (stableJson(prev.state ?? null) !== stableJson(next.state ?? null)) {
        events.push({ type: 'state', state: next.state ?? {} });
    }
    return events;
}

/** 通用回答（按 questionId 的扁平 map）→ diy2 的 `AskAnswer`（answers 数组） */
export function toDiy2AskAnswer(answer: Record<string, unknown>): AskAnswer {
    const answers: AskAnswer['answers'][number][] = [];
    for (const [id, value] of Object.entries(answer)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) {
            answers.push({ id, values: value.map((entry) => String(entry)) });
        } else if (typeof value === 'object' && value !== null) {
            const fields: Record<string, string> = {};
            for (const [key, field] of Object.entries(value)) {
                if (field !== undefined) fields[key] = String(field);
            }
            answers.push({ id, fields });
        } else {
            answers.push({ id, text: String(value) });
        }
    }
    return { answers };
}

/** 适配层的依赖：会话数据源 + 域动作（diy2 用 store 里的真实实现；单测注入假实现） */
export interface Diy2AgentDeps {
    /** 取某个房间的会话状态源（diy2: `conversationOf(chatId)`） */
    conversation(chatId: string): {
        get(): ConversationState;
        subscribe(listener: () => void): () => void;
        send(text: string, attachments?: unknown): Promise<void>;
        stop(botId?: string): void;
        cancel(): void;
        /** 上传 / 读取附件（ConversationStore 上有；缺省 = 不支持） */
        putAttachment?(input: {
            name?: string;
            mime?: string;
            bytes: Uint8Array;
            source?: 'paste' | 'drop' | 'pick' | 'tool';
        }): Promise<AttachmentRef>;
        readAttachment?(ref: AttachmentRef): Promise<{ base64: string; mime: string }>;
    };
    /** 回答提问（diy2: store 的 `answerAsk`） */
    answerAsk?(chatId: string, askId: string, answer: AskAnswer): Promise<void>;
    /** 压缩（diy2: 需 botId —— 目前不接，调用会抛「不支持」） */
    compact?(chatId: string, options: { keepTurns?: number; summarize?: boolean; reset?: boolean }): Promise<void>;
    /** 切模型 / 推理强度 */
    setModel?(chatId: string, input: { modelKey?: string; reasoningEffort?: string }): Promise<void>;
}

/**
 * 用 diy2 的会话源实现 `AgentClient`：
 *   snapshot → 当前 `ConversationState` 的映射；
 *   post     → 把通用命令翻成 diy2 动作（user.message → send、run.cancel → stop、ask.answer → answerAsk…）；
 *   watch    → 订阅会话源，对账出 `AgentEvent` 回推；
 *   cancel   → 停当前轮。
 *
 * 不支持的命令（attachments / skill.load / 未注入 compact·setModel）**明确抛错**，不静默吞。
 */
export function createDiy2AgentClient(deps: Diy2AgentDeps, chatId: string): AgentClient {
    const source = deps.conversation(chatId);
    const client: AgentClient = {
        async snapshot(threadId: string): Promise<AgentSnapshot> {
            return toAgentSnapshot(source.get(), threadId);
        },
        async post(input: AgentPostInput, _onEvent): Promise<void> {
            const command = input.command;
            switch (command.type) {
                case 'user.message': {
                    // 附件 refs 就是 diy2 putAttachment 返回的原对象（上面原样返回，不搬字）；直接透传
                    if (command.attachments === undefined || command.attachments.length === 0) {
                        await source.send(command.text);
                    } else {
                        await source.send(command.text, command.attachments);
                    }
                    return;
                }
                case 'run.cancel':
                    source.stop();
                    return;
                case 'ask.answer': {
                    if (deps.answerAsk === undefined) throw new Error('diy2 适配层没有注入 answerAsk');
                    await deps.answerAsk(chatId, command.askId, toDiy2AskAnswer(command.answer));
                    return;
                }
                case 'compact': {
                    if (deps.compact === undefined) throw new Error('diy2 适配层没有注入 compact');
                    await deps.compact(chatId, {
                        ...(command.keepTurns === undefined ? {} : { keepTurns: command.keepTurns }),
                        ...(command.summarize === undefined ? {} : { summarize: command.summarize }),
                        ...(command.reset === undefined ? {} : { reset: command.reset }),
                    });
                    return;
                }
                case 'model.set': {
                    if (deps.setModel === undefined) throw new Error('diy2 适配层没有注入 setModel');
                    await deps.setModel(chatId, {
                        ...(command.modelKey === undefined ? {} : { modelKey: command.modelKey }),
                        ...(command.reasoningEffort === undefined
                            ? {}
                            : { reasoningEffort: command.reasoningEffort }),
                    });
                    return;
                }
                default:
                    throw new Error(`diy2 适配层不支持命令：${command.type}`);
            }
        },
        watch(threadId: string, onEvent: (event: AgentEvent) => void): () => void {
            let prev = toAgentSnapshot(source.get(), threadId);
            // 订阅时把当前快照**补发一遍**（item 是 upsert，幂等）：快照请求可能比会话加载早到（拿到空），
            // 或 StrictMode 重挂时订阅在加载之后 —— 不补发的话状态会永远停在空的。
            for (const item of prev.items) onEvent({ type: 'item', item });
            if (prev.state !== undefined) onEvent({ type: 'state', state: prev.state });
            if (prev.running) onEvent({ type: 'run.started', runId: `diy2-${prev.seq}`, at: Date.now() });
            return source.subscribe(() => {
                const next = toAgentSnapshot(source.get(), threadId);
                const events = diffAgentEvents(prev, next);
                prev = next;
                for (const event of events) onEvent(event);
            });
        },
        async cancel(): Promise<void> {
            source.cancel();
        },
    };
    // 附件上传 / 读取：只有会话源真的有这两个能力才挂方法（缺了 = 公共 UI 自动禁用附件入口）
    const put = source.putAttachment;
    if (put !== undefined) {
        client.putAttachment = async (input) => (await put.call(source, input)) as unknown as AgentAttachmentRef;
    }
    const read = source.readAttachment;
    if (read !== undefined) {
        client.readAttachment = async (ref) =>
            read.call(source, ref as unknown as AttachmentRef);
    }
    return client;
}
