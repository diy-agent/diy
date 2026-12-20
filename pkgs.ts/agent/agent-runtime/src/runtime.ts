// runtime.ts —— createAgentRuntime：服务端装配点（agent 注册表 + store 端口 + 命令/事件管线）。
//
// 与 CopilotKit 的 `CopilotRuntime({ agents })` 对应；不绑任何 HTTP 框架（handler 在 handler.ts）。
//
// 一轮 `user.message` 的固定动作（adapter 只管内容事件，其余 runtime 统一做）：
//   1. 载入快照 → 追加一条 user 时间线条目（store.append）并 emit `item`；
//   2. emit `run.started`；
//   3. 订阅 `adapter.run(...)`（cold Observable）→ 原样转发内容事件；
//   4. 收尾：把累积的 assistant 文本落成一条 chat 条目（store.append + emit `item`），
//      emit `run.finished`（取消 → `cancelled`；error → `run.failed`）。

import { randomUUID } from 'node:crypto';

import type {
    AgentContextState,
    AgentEvent,
    AgentItem,
    AgentModelState,
    AgentSkillRef,
    AgentUsage,
} from '@diy-agent/agent-protocol';

import { compactItems } from './compact';
import { createDefinitionAdapter, isAgentDefinition } from './definition';
import { createAgentModelStore } from './model-store';
import { createAgentStore } from './store-strategy';
import type {
    AgentAdapter,
    AgentCommandInput,
    AgentRuntime,
    AgentRuntimeOptions,
    AgentRunInput,
    Observable,
} from './types';

const HUMAN_AUTHOR = { id: 'human:me', name: '我', role: 'human' as const };

export function createAgentRuntime(options: AgentRuntimeOptions): AgentRuntime {
    const store = options.store ?? createAgentStore(options.storeConfig ?? { kind: 'memory' });
    const modelStore = options.modelStore ?? (options.modelStoreConfig === undefined ? undefined : createAgentModelStore(options.modelStoreConfig));
    /** 正在跑的轮：threadId → abort 控制器（run.cancel / unsubscribe 都停它） */
    const active = new Map<string, { abort: AbortController }>();
    /** 每条线程上一步的 context tokens（context.usage 事件）—— 自动压缩水位用 */
    const lastContextTokens = new Map<string, number>();
    /** 每条线程的模型覆盖（model.set 设置；没设过 = 用 adapter/宿主默认） */
    const modelOverrides = new Map<string, { modelKey?: string; reasoningEffort?: string }>();

    const modelOptionsOf = () => {
        const value = typeof options.models === 'function' ? options.models() : options.models;
        if (value !== undefined) return value;
        return modelStore === undefined ? [] : modelStore.list();
    };
    /** 当前线程的模型状态（含可选目录）；没设过也没目录 = undefined */
    const modelStateOf = (threadId: string): AgentModelState | undefined => {
        const override = modelOverrides.get(threadId) ?? {};
        const catalog = modelOptionsOf();
        const state: AgentModelState = {
            ...(override.modelKey === undefined ? {} : { modelKey: override.modelKey }),
            ...(override.reasoningEffort === undefined ? {} : { reasoningEffort: override.reasoningEffort }),
            ...(catalog.length === 0 ? {} : { options: catalog }),
        };
        return Object.keys(state).length === 0 ? undefined : state;
    };

    const adapterOf = (agentId: string | undefined): AgentAdapter => {
        const key = agentId ?? 'default';
        const value = typeof options.agents === 'function' ? options.agents(key) : options.agents[key];
        if (value === undefined) throw new Error(`没有注册的 agent：${key}`);
        return isAgentDefinition(value) ? createDefinitionAdapter(value) : value;
    };

    const contextState = (threadId: string): AgentContextState | undefined => {
        const value = options.context?.(threadId);
        return value === undefined || Object.keys(value).length === 0 ? undefined : value;
    };

    const snapshot = async (threadId: string) => {
        const snap = await store.load(threadId);
        const model = modelStateOf(threadId);
        const skills = options.skills?.list() ?? [];
        const context = contextState(threadId);
        return {
            ...snap,
            running: active.has(threadId),
            ...(model === undefined ? {} : { model }),
            ...(skills.length === 0 ? {} : { skills }),
            ...(context === undefined ? {} : { context }),
        };
    };

    /** 用户消息里的 `/skill:<名>`（去重、保序） */
    const skillNamesIn = (text: string): string[] => {
        const names: string[] = [];
        for (const match of text.matchAll(/\/skill:([A-Za-z0-9_.-]+)/g)) {
            const name = match[1]!;
            if (!names.includes(name)) names.push(name);
        }
        return names;
    };

    const command = (input: AgentCommandInput): Observable<AgentEvent> => ({
        subscribe(observer) {
            let closed = false;
            let subscription: { unsubscribe(): void } | undefined;
            const emit = (event: AgentEvent): void => {
                if (closed) return;
                options.hooks?.onEvent?.(input.threadId, event);
                observer.next?.(event);
            };
            const finish = (): void => {
                if (closed) return;
                closed = true;
                observer.complete?.();
            };
            const fail = (error: unknown): void => {
                if (closed) return;
                closed = true;
                observer.error?.(error);
            };
            let claimed = false;
            /** 本订阅自己的 abort（late-unsubscribe 不能误杀同线程的新一轮） */
            let ownAbort: AbortController | undefined;
            /** 释放单写者闸门（幂等）：所有收尾写入结束后、finish/fail 之前调 */
            const release = (): void => {
                if (!claimed) return;
                claimed = false;
                active.delete(input.threadId);
            };

            void (async () => {
                try {
                    const cmd = input.command;
                    if (cmd.type === 'run.cancel') {
                        active.get(input.threadId)?.abort.abort();
                        emit({ type: 'notice', kind: 'cancelled', text: '已请求取消当前轮' });
                        finish();
                        return;
                    }
                    if (cmd.type === 'state.patch') {
                        await store.saveState?.(input.threadId, cmd.patch);
                        const snap = await store.load(input.threadId);
                        emit({ type: 'state', state: snap.state ?? cmd.patch });
                        finish();
                        return;
                    }
                    if (cmd.type === 'skill.load') {
                        const skill = options.skills?.load(cmd.name);
                        if (skill === undefined) {
                            emit({
                                type: 'skill.loaded',
                                name: cmd.name,
                                error: `没有这个技能：${cmd.name}`,
                            });
                        } else {
                            emit({ type: 'skill.loaded', name: cmd.name, skill });
                        }
                        finish();
                        return;
                    }
                    if (cmd.type === 'model.set') {
                        const prev = modelOverrides.get(input.threadId) ?? {};
                        const next: { modelKey?: string; reasoningEffort?: string } = { ...prev };
                        if (cmd.modelKey !== undefined) next.modelKey = cmd.modelKey;
                        if (cmd.reasoningEffort !== undefined) {
                            const effort = cmd.reasoningEffort.trim();
                            if (effort === '') delete next.reasoningEffort;
                            else next.reasoningEffort = effort;
                        }
                        modelOverrides.set(input.threadId, next);
                        emit({ type: 'model.changed', model: modelStateOf(input.threadId) ?? {} });
                        finish();
                        return;
                    }
                    if (cmd.type === 'ask.answer') {
                        // 阶段 2：提问回答只确认收到（adapter 侧支持 ask 后再接进 run）
                        emit({ type: 'notice', kind: 'ask.answered', text: `已收到提问回答（${cmd.askId}）` });
                        finish();
                        return;
                    }
                    if (cmd.type === 'compact') {
                        if (cmd.reset === true) {
                            if (store.replace !== undefined) {
                                await store.replace(input.threadId, []);
                            } else {
                                await store.delete?.(input.threadId);
                            }
                            emit({ type: 'notice', kind: 'reset', text: '上下文已清零' });
                            finish();
                            return;
                        }
                        const keepTurns = cmd.keepTurns ?? options.compact?.keepTurns ?? 2;
                        const snap = await store.load(input.threadId);
                        const result = compactItems(snap.items, { keepTurns });
                        if (result.dropped > 0 && store.replace !== undefined) {
                            await store.replace(input.threadId, result.items);
                            const charsOf = (list: readonly AgentItem[]): number =>
                                list.reduce((sum, item) => sum + (typeof item.text === 'string' ? item.text.length : 0), 0);
                            const summaryItem = result.items[0]!;
                            const enriched: AgentItem = {
                                ...summaryItem,
                                data: {
                                    ...summaryItem.data,
                                    before: { entries: snap.items.length, chars: charsOf(snap.items) },
                                    after: { entries: result.items.length, chars: charsOf(result.items) },
                                    ...(cmd.summarize === true ? { summarize: true } : {}),
                                },
                            };
                            await store.replace(input.threadId, [enriched, ...result.items.slice(1)]);
                            emit({ type: 'item', item: enriched });
                            emit({
                                type: 'notice',
                                kind: 'compacted',
                                text:
                                    cmd.summarize === true
                                        ? `已折叠 ${String(result.dropped)} 条更早的消息（demo 未接摘要，按折叠处理）`
                                        : `已折叠 ${String(result.dropped)} 条更早的消息`,
                            });
                        } else {
                            emit({ type: 'notice', kind: 'compacted', text: '没有可折叠的历史' });
                        }
                        finish();
                        return;
                    }
                    // 同一线程单写者（thread = 会话地址）：已有正在跑的轮 → 拒绝；先同步占位防并发
                    if (cmd.type === 'user.message') {
                        if (active.has(input.threadId)) {
                            throw new Error(
                                `线程 ${input.threadId} 已有正在跑的轮：等它结束或先 run.cancel 再发下一条`,
                            );
                        }
                        ownAbort = new AbortController();
                        active.set(input.threadId, { abort: ownAbort });
                        claimed = true;
                    }
                    if (cmd.type === 'user.message' && options.compact?.triggerTokens !== undefined) {
                        const tokens = lastContextTokens.get(input.threadId);
                        if (tokens !== undefined && tokens >= options.compact.triggerTokens && store.replace !== undefined) {
                            const before = await store.load(input.threadId);
                            const result = compactItems(before.items, { keepTurns: options.compact.keepTurns ?? 2 });
                            if (result.dropped > 0) {
                                await store.replace(input.threadId, result.items);
                                emit({ type: 'item', item: result.items[0]! });
                                emit({
                                    type: 'notice',
                                    kind: 'compacted',
                                    text: `上下文达到水位，自动折叠 ${String(result.dropped)} 条更早的消息`,
                                });
                            }
                        }
                    }

                    const adapter = adapterOf(input.agentId);
                    const runId = randomUUID();
                    const snap = await store.load(input.threadId);
                    const skillRefs: AgentSkillRef[] = [];
                    for (const name of skillNamesIn(cmd.text)) {
                        const skill = options.skills?.load(name);
                        if (skill !== undefined) skillRefs.push(skill);
                    }
                    const userItem: AgentItem = {
                        id: `u-${runId}`,
                        at: Date.now(),
                        type: 'chat',
                        author: HUMAN_AUTHOR,
                        status: 'done',
                        text: cmd.text,
                        ...(skillRefs.length === 0 ? {} : { data: { skills: skillRefs } }),
                    };
                    await store.append(input.threadId, [userItem]);
                    emit({ type: 'item', item: userItem });
                    emit({ type: 'run.started', runId, at: Date.now() });

                    const abort = ownAbort!;
                    let reply = '';
                    let failed: string | undefined;
                    /**
                     * 本轮产生、收尾时要落 store 的条目（保持事件到达顺序）：
                     *   · adapter 发的 `item` 事件（step / ask 等）；
                     *   · 由 `reasoning.delta` / `tool.call` / `tool.result` 归约出的 reasoning / tool 条目
                     *     —— 与前端 reducer 的 id 口径相同（reasoning-<runId> / tool-<callId>），
                     *     否则刷新后 snapshot 里没有过程（过程组折叠就不见了）。
                     */
                    const pendingItems: AgentItem[] = [];
                    const pendingById = new Map<string, AgentItem>();
                    /** 轮内实时用量 / 金额（turn.usage 的累计值）→ 写进 run.finished */
                    let runUsage: AgentUsage | undefined;
                    let runCost: number | undefined;
                    const upsertPending = (item: AgentItem): void => {
                        const existing = pendingById.get(item.id);
                        if (existing !== undefined) {
                            pendingItems[pendingItems.indexOf(existing)] = item;
                        } else {
                            pendingItems.push(item);
                        }
                        pendingById.set(item.id, item);
                    };

                    const modelOverride = modelOverrides.get(input.threadId);
                    const runModel: AgentModelState | undefined =
                        modelOverride === undefined
                            ? undefined
                            : {
                                  ...(modelOverride.modelKey === undefined ? {} : { modelKey: modelOverride.modelKey }),
                                  ...(modelOverride.reasoningEffort === undefined
                                      ? {}
                                      : { reasoningEffort: modelOverride.reasoningEffort }),
                              };
                    const runInput: AgentRunInput = {
                        runId,
                        threadId: input.threadId,
                        command: cmd,
                        history: snap.items,
                        ...(snap.state === undefined ? {} : { state: snap.state }),
                        signal: abort.signal,
                        ...(options.tools === undefined ? {} : { tools: options.tools }),
                        ...(runModel === undefined ? {} : { model: runModel }),
                        ...(skillRefs.length === 0 ? {} : { skills: skillRefs }),
                        ...(input.context === undefined ? {} : { context: input.context }),
                    };

                    await new Promise<void>((resolve) => {
                        subscription = adapter.run(runInput).subscribe({
                            next: (event) => {
                                if (event.type === 'text.delta') reply += event.delta;
                                if (event.type === 'item') upsertPending(event.item);
                                if (event.type === 'reasoning.delta') {
                                    const id = `reasoning-${runId}`;
                                    const existing = pendingById.get(id);
                                    const text = `${typeof existing?.text === 'string' ? existing.text : ''}${event.delta}`;
                                    upsertPending({
                                        ...(existing ?? {
                                            id,
                                            at: Date.now(),
                                            type: 'reasoning',
                                            status: 'streaming',
                                        }),
                                        text,
                                        data: { chars: text.length },
                                    });
                                }
                                if (event.type === 'tool.call') {
                                    const id = `tool-${event.callId}`;
                                    const existing = pendingById.get(id);
                                    upsertPending({
                                        ...(existing ?? { id, at: Date.now(), type: 'tool' }),
                                        status: 'streaming',
                                        data: {
                                            ...existing?.data,
                                            callId: event.callId,
                                            name: event.name,
                                            input: event.input,
                                        },
                                    });
                                }
                                if (event.type === 'tool.result') {
                                    const id = `tool-${event.callId}`;
                                    const existing = pendingById.get(id);
                                    upsertPending({
                                        ...(existing ?? { id, at: Date.now(), type: 'tool' }),
                                        status: event.isError === true ? 'failed' : 'done',
                                        data: {
                                            ...existing?.data,
                                            callId: event.callId,
                                            output: event.output,
                                            ...(event.isError === true ? { isError: true } : {}),
                                        },
                                    });
                                }
                                if (event.type === 'context.usage' && event.tokens !== undefined) {
                                    lastContextTokens.set(input.threadId, event.tokens);
                                }
                                if (event.type === 'turn.usage') {
                                    runUsage = event.running?.usage ?? event.usage;
                                    runCost = event.running?.cost ?? event.cost ?? runCost;
                                }
                                emit(event);
                            },
                            error: (error) => {
                                failed = error instanceof Error ? error.message : String(error);
                                resolve();
                            },
                            complete: () => {
                                resolve();
                            },
                        });
                    });
                    for (const item of pendingById.values()) {
                        if (item.type === 'reasoning' && item.status === 'streaming') {
                            upsertPending({ ...item, status: 'done' });
                        }
                    }
                    if (pendingItems.length > 0) await store.append(input.threadId, pendingItems);

                    if (failed !== undefined) {
                        // 失败也要落一条 error 条目（刷新后还在）：以前只发 run.failed，前端一刷新就什么都不剩
                        const errorItem: AgentItem = {
                            id: `error-${runId}`,
                            at: Date.now(),
                            type: 'error',
                            status: 'failed',
                            text: failed,
                            data: { runId },
                        };
                        await store.append(input.threadId, [errorItem]);
                        emit({ type: 'item', item: errorItem });
                        emit({ type: 'run.failed', runId, message: failed });
                        release();
                        finish();
                        return;
                    }

                    if (reply.trim() !== '') {
                        const botItem: AgentItem = {
                            id: `b-${runId}`,
                            at: Date.now(),
                            type: 'chat',
                            author: adapter.author ?? { id: adapter.id, name: adapter.id, role: 'bot' },
                            status: 'done',
                            text: reply,
                        };
                        await store.append(input.threadId, [botItem]);
                        emit({ type: 'item', item: botItem });
                    }
                    const context = contextState(input.threadId);
                    if (context !== undefined) emit({ type: 'context.changed', context });
                    emit({
                        type: 'run.finished',
                        runId,
                        reason: abort.signal.aborted ? 'cancelled' : 'done',
                        ...(runUsage === undefined ? {} : { usage: runUsage }),
                        ...(runCost === undefined ? {} : { cost: runCost }),
                    });
                    release();
                    finish();
                } catch (error) {
                    release();
                    fail(error);
                } finally {
                    // 单写者闸门在收尾（含最后的 store.append）全部结束后才释放
                    release();
                }
            })();

            return {
                unsubscribe(): void {
                    closed = true;
                    subscription?.unsubscribe();
                    // 只停本订阅自己的 run（不能用 active.get(threadId)：可能已是下一轮的）
                    ownAbort?.abort();
                },
            };
        },
    });

    return {
        store,
        ...(options.auth === undefined ? {} : { auth: options.auth }),
        snapshot,
        command,
    };
}
