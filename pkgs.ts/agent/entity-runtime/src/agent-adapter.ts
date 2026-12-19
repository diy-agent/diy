// agent-adapter.ts —— diy2 的 BotRuntime（聊天后端）→ 通用 agent 协议的 AgentAdapter（批 18 / u57）。
//
// 目标：diy2 聊天与 demo 共用同一条 agent-runtime 服务入口（createAgentService），差异只剩
// tools / 参数配置。这里**旁路**把 BotRuntime 的 ChatEvent 翻成 AgentEvent（不改 BotRuntime 的
// emit 行为、不改域表）：diy2 的会话 / 投递 / 领域工具照旧，只是外面多一层通用服务壳。
//
// 用法（装配方）：
//   const hub = new Set<(e: ChatEvent) => void>();
//   const runtime = new BotRuntime({ ..., emit: (e) => hub.forEach((l) => l(e)) });
//   const adapter = createBotRuntimeAgentAdapter({
//       runtime, subscribe: (l) => { hub.add(l); return () => hub.delete(l); }, botId: spec.botId,
//   });

import type { AgentAdapter, AgentRunInput, AgentStore, Observable } from '@diy-agent/agent-runtime';
import type {
    AgentAskOption,
    AgentAskQuestion,
    AgentAskRequest,
    AgentAuthor,
    AgentEvent,
    AgentItem,
    AgentSnapshot,
} from '@diy-agent/agent-protocol';
import type { AskRequest, Author, ChatEvent, Item } from '@diy-agent/agent';

import type { BotRuntime } from './bot-runtime';

/** diy2 的 `Item` → 通用 `AgentItem`（域字段进 data；与 entity-chat/agent-source 的映射同口径） */
export function botItemToAgentItem(item: Item): AgentItem {
    const envelope: Record<string, unknown> = { turnId: item.turnId };
    if (item.turn !== undefined) envelope['turn'] = item.turn;
    if (item.order !== undefined) envelope['order'] = item.order;
    if (item.source !== undefined) envelope['source'] = item.source;
    if (item.scope !== undefined) envelope['scope'] = item.scope;
    if (item.target !== undefined) envelope['target'] = item.target;
    if (item.origin !== undefined) envelope['origin'] = item.origin;
    if (item.notify !== undefined) envelope['notify'] = item.notify;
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
        data: envelope,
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
                data: { ...(base.data ?? {}), chars: item.data.chars },
            };
        case 'notice': {
            const { text, ...rest } = item.data;
            return { ...base, text, data: { ...(base.data ?? {}), ...rest } };
        }
        case 'tool':
            return { ...base, data: { ...(base.data ?? {}), ...item.data } };
        case 'error':
            return { ...base, text: item.data.message, data: { ...(base.data ?? {}), ...item.data } };
    }
}

/** diy2 的 `AskRequest` → 通用 `AgentAskRequest`（通用字段子集） */
export function botAskToAgentAsk(request: AskRequest): AgentAskRequest {
    const questions: AgentAskQuestion[] = request.questions.map((question) => ({
        id: question.id,
        question: question.question,
        kind: question.kind,
        ...(question.options === undefined
            ? {}
            : {
                  options: question.options.map(
                      (option): AgentAskOption => ({
                          value: option.value,
                          label: option.label,
                          ...(option.description === undefined ? {} : { description: option.description }),
                      }),
                  ),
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

/**
 * BotRuntime → `AgentStore`（agent-runtime 的快照 / 追加端口）：
 *   load → `BotRuntime.items()` 映射成 `AgentItem[]`（历史来自 diy2 自己的 chat_entries）；
 *   append = no-op（BotRuntime.say 已经落库，这里再写就重复）。
 * 用途：diy2 的 `createAgentService` 传上它，`/api/agent/snapshot` 就能看到房间历史。
 */
export function createBotRuntimeAgentStore(options: {
    resolve(threadId: string): BotRuntime | undefined;
}): AgentStore {
    return {
        async load(threadId: string): Promise<AgentSnapshot> {
            const actor = options.resolve(threadId);
            const items = actor === undefined ? [] : actor.items().map(botItemToAgentItem);
            const seq = items.reduce((max, item) => Math.max(max, item.seq ?? 0), 0);
            return { threadId, seq, items };
        },
        async append(): Promise<void> {
            /* BotRuntime 自己落库；no-op */
        },
    };
}

export interface BotRuntimeAgentAdapterOptions {
    /** 房间运行时（一个 BotRuntime = 一个 thread） */
    runtime: BotRuntime;
    /** 订阅房间事件（装配方把 `deps.emit` 扇出；harness 的 `subscribe` 就是） */
    subscribe(listener: (event: ChatEvent) => void): () => void;
    /** 房间的 bot id（缺省 `spec.botId` 由装配方给）；不传 = 用 runtime 的默认收件人 */
    botId?: string;
    /** adapter 在时间线上的身份（缺省 `{ id: botId ?? 'diy2', name: botId ?? 'diy2', role: 'bot' }`） */
    author?: AgentAuthor;
    /** 发消息时用的人的身份（缺省 我） */
    human?: Author;
}

/**
 * BotRuntime → `AgentAdapter`：
 *   run(user.message) → `runtime.say(...)`（等这一轮跑完），期间把旁路收到的
 *   `item` / `ask` / `error` 翻成通用 `AgentEvent` 推给 observer；say resolve → complete。
 *   abort → `runtime.cancel`；`cancel(runId)` 同上。
 * 其它命令（run.cancel / ask.answer / compact / model.set）不在这里处理 —— 它们走 diy2 自己的入口。
 */
export function createBotRuntimeAgentAdapter(options: BotRuntimeAgentAdapterOptions): AgentAdapter {
    const { runtime, subscribe } = options;
    const author: AgentAuthor = options.author ?? {
        id: options.botId ?? 'diy2',
        name: options.botId ?? 'diy2',
        role: 'bot',
    };
    const human: Author = options.human ?? { id: 'human:me', name: '我', color: '#888888', role: 'human' };

    const cancelRun = (): void => {
        runtime.cancel(options.botId === undefined ? {} : { botId: options.botId });
    };

    return {
        id: author.id,
        author,
        cancel(): void {
            cancelRun();
        },
        run(input: AgentRunInput): Observable<AgentEvent> {
            return {
                subscribe(observer): { unsubscribe(): void } {
                    let closed = false;
                    const off = (): void => {
                        closed = true;
                        unsubscribe();
                        input.signal.removeEventListener('abort', onAbort);
                    };
                    const emit = (event: AgentEvent): void => {
                        if (closed) return;
                        observer.next?.(event);
                    };
                    const onAbort = (): void => {
                        cancelRun();
                    };
                    const unsubscribe = subscribe((event) => {
                        if (event.kind === 'item') {
                            // runtime 会自己为 user.message 造一条 `u-<runId>` 用户条目；diy2 的 BotRuntime.say
                            // 也会落一条人类 chat 条目 —— 跳过后者，否则时间线上两条「我说的话」。
                            if (event.item.type === 'chat' && event.item.author?.role === 'human') return;
                            emit({ type: 'item', item: botItemToAgentItem(event.item) });
                        } else if (event.kind === 'ask') {
                            emit({ type: 'ask', runId: input.runId, ask: botAskToAgentAsk(event.request) });
                        } else if (event.kind === 'error') {
                            emit({ type: 'notice', kind: 'error', text: event.message });
                        }
                    });
                    input.signal.addEventListener('abort', onAbort, { once: true });

                    if (input.command.type !== 'user.message') {
                        emit({
                            type: 'notice',
                            kind: 'unsupported',
                            text: `BotRuntime 适配层只处理 user.message（收到 ${input.command.type}）`,
                        });
                        off();
                        observer.complete?.();
                        return { unsubscribe: () => {} };
                    }

                    void runtime
                        .say({
                            text: input.command.text,
                            author: human,
                            ...(options.botId === undefined ? {} : { recipients: [options.botId] }),
                        })
                        .then(
                            () => {
                                if (closed) return;
                                off();
                                observer.complete?.();
                            },
                            (error: unknown) => {
                                if (closed) return;
                                off();
                                observer.error?.(error);
                            },
                        );

                    return {
                        unsubscribe(): void {
                            if (closed) return;
                            off();
                        },
                    };
                },
            };
        },
    };
}
