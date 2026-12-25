// service.ts —— 子 agent 基础模块的实现：树身份 / 生命周期 / 结算等待 / 生命周期事件。
// 消息的构造与投递在 delivery.ts。
//
// 边界（用户拍板 2026-12-25）：
//   · 这里不认识上层概念 —— 只认 @diy-agent/subagent-contracts 的类型与端口；
//   · 上层通过 deps.policy / deps.context / deps.resolver 注入「控制 + 附加值」；
//     下层不读 `meta` 里的内容，只透传；
//   · 真正的宿主能力（建子 / 投递 / 停止）由 deps.adapter 提供，组合根负责接现有宿主。
import {
    SubagentError,
    isTerminalState,
    type SubagentAdapter,
    type SubagentContextPort,
    type SubagentEvent,
    type SubagentEventKind,
    type SubagentId,
    type SubagentListQuery,
    type SubagentMessage,
    type SubagentMessageQuery,
    type SubagentOutcome,
    type SubagentPolicyPort,
    type SubagentRecord,
    type SubagentRuntime,
    type SubagentSendRequest,
    type SubagentStartRequest,
    type SubagentStartResult,
    type SubagentState,
    type SubagentTargetResolver,
} from '@diy-agent/subagent-contracts';

import { createSubagentDelivery } from './delivery.js';

export interface SubagentServiceDeps {
    adapter: SubagentAdapter;
    /** 上层实现的控制端口（开工 / 发消息前问；事件也给它） */
    policy?: SubagentPolicyPort;
    /** 上层实现的附加值端口 */
    context?: SubagentContextPort;
    /** 上层实现的别名解析（如 'parent'） */
    resolver?: SubagentTargetResolver;
    /** 树最大深度的绝对值（默认 1：只允许一层子，禁止孙） */
    maxDepth?: number;
    now?: () => number;
    newMessageId?: () => string;
    /** 消息流水上限（透传给 delivery；默认 1000） */
    historyLimit?: number;
}

interface Waiter {
    resolve: (value: { timedOut: boolean; state: SubagentState }) => void;
    timer?: ReturnType<typeof setTimeout>;
    onAbort?: () => void;
    signal?: AbortSignal;
}

const detailOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export function createSubagentService(deps: SubagentServiceDeps): SubagentRuntime {
    const now = deps.now ?? ((): number => Date.now());
    const maxDepth = deps.maxDepth ?? 1;
    const delivery = createSubagentDelivery({
        adapter: deps.adapter,
        now,
        ...(deps.newMessageId === undefined ? {} : { newMessageId: deps.newMessageId }),
        ...(deps.historyLimit === undefined ? {} : { historyLimit: deps.historyLimit }),
    });
    const records = new Map<SubagentId, SubagentRecord>();
    const listeners = new Set<(event: SubagentEvent) => void>();
    const waiters = new Map<SubagentId, Waiter[]>();

    const emit = async (
        kind: SubagentEventKind,
        record: SubagentRecord,
        extra?: { message?: SubagentMessage; outcome?: SubagentOutcome; reason?: string },
    ): Promise<void> => {
        const event: SubagentEvent = {
            kind,
            at: now(),
            rootId: record.rootId,
            id: record.id,
            parentId: record.parentId,
            ...(extra?.message === undefined ? {} : { message: extra.message }),
            ...(extra?.outcome === undefined ? {} : { outcome: extra.outcome }),
            ...(extra?.reason === undefined ? {} : { reason: extra.reason }),
        };
        for (const listener of listeners) {
            try {
                listener(event);
            } catch {
                /* 订阅方自己出错不拖垮基础层（上层自己记日志） */
            }
        }
        if (deps.policy?.onEvent !== undefined) {
            try {
                await deps.policy.onEvent(event);
            } catch {
                /* 同上：上层回调异常不影响基础层状态机 */
            }
        }
    };

    const put = (record: SubagentRecord): void => {
        records.set(record.id, record);
    };

    const patch = (id: SubagentId, change: Partial<SubagentRecord>): SubagentRecord => {
        const current = records.get(id);
        if (current === undefined) {
            throw new SubagentError('not-found', `子 agent 不存在：${id}`);
        }
        const next: SubagentRecord = { ...current, ...change, updatedAt: now() };
        records.set(id, next);
        return next;
    };

    const removeWaiter = (id: SubagentId, waiter: Waiter): void => {
        const list = waiters.get(id);
        if (list === undefined) return;
        const index = list.indexOf(waiter);
        if (index >= 0) list.splice(index, 1);
        if (list.length === 0) waiters.delete(id);
    };

    const terminal = (id: SubagentId, state: SubagentState): void => {
        const list = waiters.get(id);
        if (list === undefined) return;
        waiters.delete(id);
        for (const waiter of list) {
            if (waiter.timer !== undefined) clearTimeout(waiter.timer);
            if (waiter.onAbort !== undefined && waiter.signal !== undefined) {
                waiter.signal.removeEventListener('abort', waiter.onAbort);
            }
            waiter.resolve({ timedOut: false, state });
        }
    };

    const decide = (decision: { allow: boolean; reason?: string }, what: string): void => {
        if (!decision.allow) {
            throw new SubagentError('policy-denied', decision.reason ?? `${what}：上层策略拒绝`);
        }
    };

    const runtime: SubagentRuntime = {
        registerRoot: (input) => {
            const existing = records.get(input.id);
            if (existing !== undefined) return existing;
            const at = now();
            const record: SubagentRecord = {
                id: input.id,
                ...(input.name === undefined ? {} : { name: input.name }),
                parentId: null,
                rootId: input.id,
                depth: 0,
                state: 'running',
                ...(input.meta === undefined ? {} : { meta: input.meta }),
                createdAt: at,
                updatedAt: at,
            };
            put(record);
            return record;
        },

        adopt: (input): SubagentRecord => {
            const existing = records.get(input.id);
            if (existing !== undefined) return existing;
            const parent = input.parentId === null ? null : (records.get(input.parentId) ?? undefined);
            if (input.parentId !== null && parent === undefined) {
                throw new SubagentError('parent-not-found', `父 agent 不存在：${input.parentId}`);
            }
            const at = input.createdAt ?? now();
            const record: SubagentRecord = {
                id: input.id,
                ...(input.name === undefined ? {} : { name: input.name }),
                parentId: parent?.id ?? null,
                rootId: input.rootId ?? parent?.rootId ?? input.id,
                depth: parent === null || parent === undefined ? 0 : parent.depth + 1,
                ...(input.label === undefined ? {} : { label: input.label }),
                state: input.state ?? 'running',
                ...(input.meta === undefined ? {} : { meta: input.meta }),
                createdAt: at,
                updatedAt: at,
            };
            put(record);
            return record;
        },

        start: async (request: SubagentStartRequest): Promise<SubagentStartResult> => {
            const parent = records.get(request.parentId);
            if (parent === undefined) {
                throw new SubagentError('parent-not-found', `父 agent 不存在：${request.parentId}`);
            }
            const depth = parent.depth + 1;
            if (depth > maxDepth) {
                throw new SubagentError(
                    'depth-limit',
                    `子 agent 树深超过上限（maxDepth=${String(maxDepth)}）——父深度 ${String(parent.depth)}`,
                );
            }
            if (deps.policy?.allowStart !== undefined) {
                decide(await deps.policy.allowStart(request, { parent }), '开工');
            }
            const spawned = await deps.adapter.spawn({ parent, request });
            if (records.has(spawned.id)) {
                throw new SubagentError('duplicate-id', `子 agent id 已存在：${spawned.id}`);
            }
            const name = spawned.name ?? request.name;
            const at = now();
            const child: SubagentRecord = {
                id: spawned.id,
                ...(name === undefined ? {} : { name }),
                parentId: parent.id,
                rootId: parent.rootId,
                depth,
                ...(request.label === undefined ? {} : { label: request.label }),
                state: 'starting',
                ...(request.meta === undefined ? {} : { meta: request.meta }),
                createdAt: at,
                updatedAt: at,
            };
            put(child);
            await emit('created', child);

            const message = delivery.compose({
                fromId: parent.id,
                toId: child.id,
                text: request.prompt,
            });
            try {
                await delivery.deliver(message, { first: true });
            } catch (cause) {
                const failed = patch(child.id, { state: 'failed' });
                await emit('failed', failed, { reason: detailOf(cause) });
                throw new SubagentError('adapter-failed', `首条消息投递失败：${detailOf(cause)}`);
            }
            const running = patch(child.id, { state: 'running' });
            await emit('started', running, { message });
            return {
                childId: running.id,
                ...(running.name === undefined ? {} : { name: running.name }),
                messageId: message.id,
            };
        },

        send: async (request: SubagentSendRequest): Promise<{ messageId: string; toId: SubagentId }> => {
            const from = records.get(request.fromId);
            if (from === undefined) {
                throw new SubagentError('not-found', `发送方不存在：${request.fromId}`);
            }
            let toId: SubagentId | undefined = records.has(request.to) ? request.to : undefined;
            if (toId === undefined && deps.resolver?.resolveTarget !== undefined) {
                toId = deps.resolver.resolveTarget({ from, to: request.to });
            }
            if (toId === undefined) {
                throw new SubagentError('target-not-found', `找不到目标：${request.to}`);
            }
            const to = records.get(toId);
            if (to === undefined) {
                throw new SubagentError('target-not-found', `找不到目标：${request.to}`);
            }
            if (to.rootId !== from.rootId) {
                throw new SubagentError('target-out-of-tree', `目标不在同一棵子 agent 树里：${request.to}`);
            }
            if (deps.policy?.allowSend !== undefined) {
                decide(await deps.policy.allowSend(request, { from, to }), '发消息');
            }
            const message = await delivery
                .send({
                    fromId: from.id,
                    toId: to.id,
                    text: request.text,
                    ...(request.replyTo === undefined ? {} : { replyTo: request.replyTo }),
                    ...(request.meta === undefined ? {} : { meta: request.meta }),
                })
                .catch((cause: unknown) => {
                    throw new SubagentError('adapter-failed', `消息投递失败：${detailOf(cause)}`);
                });
            await emit('message', to, { message });
            return { messageId: message.id, toId: to.id };
        },

        get: (id) => records.get(id),

        list: (query?: SubagentListQuery): SubagentRecord[] =>
            [...records.values()].filter((record) => {
                if (query?.rootId !== undefined && record.rootId !== query.rootId) return false;
                if (query?.parentId !== undefined && record.parentId !== query.parentId) return false;
                if (query?.state !== undefined && record.state !== query.state) return false;
                return true;
            }),

        messages: (query?: SubagentMessageQuery): SubagentMessage[] => delivery.messages(query),

        contextFor: async (id) => {
            const child = records.get(id);
            if (child === undefined) {
                throw new SubagentError('not-found', `子 agent 不存在：${id}`);
            }
            if (deps.context === undefined) return {};
            const parent = child.parentId === null ? null : (records.get(child.parentId) ?? null);
            return (await deps.context.contribute({ child, parent })) ?? {};
        },

        settle: async ({ id, outcome }) => {
            const record = records.get(id);
            if (record === undefined) {
                throw new SubagentError('not-found', `子 agent 不存在：${id}`);
            }
            if (isTerminalState(record.state)) return; // 幂等：结算事件只生效一次
            const state: SubagentState =
                outcome.status === 'completed' ? 'settled' : outcome.status === 'failed' ? 'failed' : 'stopped';
            const kind: SubagentEventKind =
                outcome.status === 'completed' ? 'settled' : outcome.status === 'failed' ? 'failed' : 'stopped';
            const next = patch(id, { state });
            await emit(kind, next, {
                outcome,
                ...(outcome.summary === undefined ? {} : { reason: outcome.summary }),
            });
            terminal(id, state);
        },

        stop: async (id, reason) => {
            const record = records.get(id);
            if (record === undefined) {
                throw new SubagentError('not-found', `子 agent 不存在：${id}`);
            }
            if (isTerminalState(record.state)) return;
            if (deps.adapter.stop !== undefined) {
                await deps.adapter.stop({ id, ...(reason === undefined ? {} : { reason }) });
            }
            const next = patch(id, { state: 'stopped' });
            await emit('stopped', next, reason === undefined ? undefined : { reason });
            terminal(id, 'stopped');
        },

        waitSettled: async ({ id, timeoutMs, signal }) => {
            const record = records.get(id);
            if (record === undefined) {
                throw new SubagentError('not-found', `子 agent 不存在：${id}`);
            }
            if (isTerminalState(record.state)) {
                return { timedOut: false, state: record.state };
            }
            return await new Promise<{ timedOut: boolean; state: SubagentState }>((resolve) => {
                const waiter: Waiter = { resolve, ...(signal === undefined ? {} : { signal }) };
                const list = waiters.get(id) ?? [];
                list.push(waiter);
                waiters.set(id, list);
                if (timeoutMs !== undefined) {
                    waiter.timer = setTimeout(() => {
                        removeWaiter(id, waiter);
                        if (waiter.onAbort !== undefined && signal !== undefined) {
                            signal.removeEventListener('abort', waiter.onAbort);
                        }
                        resolve({ timedOut: true, state: records.get(id)?.state ?? 'starting' });
                    }, timeoutMs);
                }
                if (signal !== undefined) {
                    const onAbort = (): void => {
                        removeWaiter(id, waiter);
                        if (waiter.timer !== undefined) clearTimeout(waiter.timer);
                        resolve({ timedOut: true, state: records.get(id)?.state ?? 'starting' });
                    };
                    waiter.onAbort = onAbort;
                    signal.addEventListener('abort', onAbort, { once: true });
                }
            });
        },

        on: (listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
    };

    return runtime;
}
