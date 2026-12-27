// wait-bus.ts —— 通用等待核（批 4）：单调 cursor 的变更总线 + 带 cursor 的长轮询 + opId 完成认领。
//
// 为什么要有它：`chat.wait` 以前只有「房间新条目」一个用途，而且靠 200ms 一次 DB 轮询；
// `run_code` 里想等别的事（压缩完 / 作业完 / 轮收尾）只能 `sleep` + 自己猜判据。
// 三件套（watch / waitIdle / op.wait）共用这一个核：变化 → 入环 + 同步唤醒等待方；
// 等待方一律「带 cursor 的长轮询」，中断走 AbortSignal（WS 断开 / 显式 cancel 都会 abort）。
//
// cursor ≠ 条目 seq：它是**变更**的单调序号（从 1 起，一次 publish 一个）。
// 调用方标准用法：拿 cursor（`watch` 不传 sinceCursor）→ 读一次 → 带 cursor 续等；
// 中间的变化都在环里，不会因为「先读后等」漏掉。
// cursor 过期（服务重启 / 环被覆盖 / 乱传）回 `cursorExpired: true` —— 调用方全量重读，不能静默。

export interface ChangeEvent {
    /** 单调递增的全局序号（从 1 开始；一次 publish +1） */
    cursor: number;
    /** 作用域：`chat:<id>` / `task:<id>` / `job:<id>` / `global` / `op:<opId>` */
    scope: string;
    /** 变化种类（房间事件的 kind / `activity` / `job.state` / `compact` …） */
    kind: string;
    at: number;
}

export type EventFilter = (event: ChangeEvent) => boolean;

export interface BacklogResult {
    events: ChangeEvent[];
    cursorExpired: boolean;
}

export interface WaitResult extends BacklogResult {
    /**
     * 下次续等用它的 cursor：有事件 = 最后一条事件的 cursor；超时 / 取消 = **你传入的 afterCursor**
     * （不推进 —— 被 filter 过滤掉的其它事件不算你的进度，换 filter/换 scope 复用同一 cursor 不会漏）
     */
    cursor: number;
    timedOut: boolean;
}

export interface ChangeBusWatchOptions {
    afterCursor: number;
    filter?: EventFilter;
    timeoutMs: number;
    signal?: AbortSignal;
}

export interface ChangeBus {
    /** 当前 cursor（最近一次 publish 的序号；还没有变化 = 0） */
    readonly cursor: number;
    /** 正挂在长轮询上的等待数（并发上限用） */
    readonly waiting: number;
    publish(scope: string, kind: string): ChangeEvent;
    /** sinceCursor 之后（且匹配 filter）的变化；cursor 过期 → cursorExpired: true */
    backlog(afterCursor: number, filter?: EventFilter): BacklogResult;
    /** 带 cursor 的长轮询：已有匹配事件立即返回，否则等到 timeoutMs / 被 abort */
    watch(options: ChangeBusWatchOptions): Promise<WaitResult>;
    /** 清空（关服 / 测试）：环与 cursor 归零，并唤醒所有等待方（定时器不留） */
    reset(): void;
}

/** 并发等待上限：超过 = 调用方开了太多长轮询（会拖垮事件循环 + 占连接） */
export const MAX_WAITERS = 64;
/** 单次 watch 最多带回的变更条数（只要指针，不带 items 全文） */
export const MAX_EVENTS_PER_RETURN = 100;
/** 环的容量（超出丢最老）：给「读-等之间」留的缓冲窗口 */
export const DEFAULT_CHANGE_CAPACITY = 4096;

export function createChangeBus(
    options: { capacity?: number; maxWaiters?: number } = {},
): ChangeBus {
    const capacity = options.capacity ?? DEFAULT_CHANGE_CAPACITY;
    const maxWaiters = options.maxWaiters ?? MAX_WAITERS;
    let log: ChangeEvent[] = [];
    let current = 0;
    let waiting = 0;
    /** `null` 只发给等待方 = 服务清空（reset），当作「超时」收尾 */
    const listeners = new Set<(event: ChangeEvent | null) => void>();

    const publish = (scope: string, kind: string): ChangeEvent => {
        const event: ChangeEvent = { cursor: ++current, scope, kind, at: Date.now() };
        log.push(event);
        if (log.length > capacity) log = log.slice(log.length - capacity);
        for (const listener of Array.from(listeners)) listener(event);
        return event;
    };

    const backlog = (afterCursor: number, filter?: EventFilter): BacklogResult => {
        const oldest = log.length > 0 ? log[0]!.cursor : current + 1;
        // 大于当前（来自重启前 / 乱传）或老于环里最老一条的前一位（已被覆盖）⇒ 过期
        if (afterCursor < 0 || afterCursor > current || afterCursor < oldest - 1) {
            return { events: [], cursorExpired: true };
        }
        const events = log.filter(
            (event) => event.cursor > afterCursor && (filter === undefined || filter(event)),
        );
        return { events, cursorExpired: false };
    };

    const watch = (opts: ChangeBusWatchOptions): Promise<WaitResult> => {
        const { afterCursor, filter, timeoutMs, signal } = opts;
        const first = backlog(afterCursor, filter);
        if (first.cursorExpired) {
            return Promise.resolve({
                events: [],
                cursorExpired: true,
                cursor: current,
                timedOut: false,
            });
        }
        if (first.events.length > 0) {
            const events = first.events.slice(0, MAX_EVENTS_PER_RETURN);
            return Promise.resolve({
                events,
                cursorExpired: false,
                cursor: events[events.length - 1]!.cursor,
                timedOut: false,
            });
        }
        if (timeoutMs <= 0 || signal?.aborted === true) {
            return Promise.resolve({ events: [], cursorExpired: false, cursor: afterCursor, timedOut: true });
        }
        if (waiting >= maxWaiters) {
            return Promise.reject(
                new Error(
                    `等待并发已满（${String(maxWaiters)} 条长轮询挂着）—— 先收几个再开新的等待`,
                    { cause: { code: 'wait/too-many-waiters' } },
                ),
            );
        }
        waiting += 1;
        return new Promise<WaitResult>((resolve) => {
            let settled = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const cleanup = (): void => {
                if (timer !== undefined) clearTimeout(timer);
                listeners.delete(onEvent);
                signal?.removeEventListener('abort', onAbort);
            };
            const finish = (result: WaitResult): void => {
                if (settled) return;
                settled = true;
                cleanup();
                waiting -= 1;
                resolve(result);
            };
            const onEvent = (event: ChangeEvent | null): void => {
                if (event === null) {
                    finish({ events: [], cursorExpired: false, cursor: afterCursor, timedOut: true });
                    return;
                }
                if (filter !== undefined && !filter(event)) return;
                const result = backlog(afterCursor, filter);
                const events = result.events.slice(0, MAX_EVENTS_PER_RETURN);
                finish({
                    events,
                    cursorExpired: result.cursorExpired,
                    cursor: events[events.length - 1]?.cursor ?? current,
                    timedOut: false,
                });
            };
            const onAbort = (): void => {
                finish({ events: [], cursorExpired: false, cursor: afterCursor, timedOut: true });
            };
            timer = setTimeout(onAbort, timeoutMs);
            (timer as { unref?: () => void }).unref?.();
            listeners.add(onEvent);
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    };

    const reset = (): void => {
        log = [];
        current = 0;
        for (const listener of Array.from(listeners)) listener(null);
        listeners.clear();
    };

    return {
        get cursor() {
            return current;
        },
        get waiting() {
            return waiting;
        },
        publish,
        backlog,
        watch,
        reset,
    };
}

// ─── opId：受理即返的操作的完成认领 ────────────────────────────────

export type OpState = 'pending' | 'done' | 'failed' | 'cancelled';

export interface OpRecord {
    opId: string;
    /** 发起方（如 `chat.compact` / `maintenance.run`） */
    kind: string;
    /** 归属作用域（如 `chat:<id>`），`settleFirst` 按它配对 */
    scope: string;
    state: OpState;
    createdAt: number;
    endedAt?: number;
    result?: unknown;
    error?: string;
}

export interface OpOutcome {
    state: 'done' | 'failed' | 'cancelled';
    result?: unknown;
    error?: string;
}

export interface OpRegistry {
    start(input: { opId: string; kind: string; scope: string }): OpRecord;
    /** 结算一条 op；返回是否命中（未知 opId = false） */
    settle(opId: string, outcome: OpOutcome): boolean;
    /**
     * 找**最早一条 pending**（kind + scope 相同）并结算 —— 事件里没带 opId 时按先来先认领。
     * 没找到 → undefined。
     */
    settleFirst(input: { kind: string; scope: string; outcome: OpOutcome }): OpRecord | undefined;
    get(opId: string): OpRecord | undefined;
    list(): OpRecord[];
    /** 清空（关服 / 测试） */
    reset(): void;
}

export const DEFAULT_OP_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_OP_LIMIT = 500;

export function createOpRegistry(
    options: { ttlMs?: number; limit?: number; now?: () => number } = {},
): OpRegistry {
    const ttlMs = options.ttlMs ?? DEFAULT_OP_TTL_MS;
    const limit = options.limit ?? DEFAULT_OP_LIMIT;
    const now = options.now ?? Date.now;
    const records = new Map<string, OpRecord>();

    /** 终态且超过 TTL 的删掉；超量时老的终态先丢（pending 的不动） */
    const prune = (): void => {
        const at = now();
        for (const [opId, record] of records) {
            if (record.state !== 'pending' && at - (record.endedAt ?? record.createdAt) > ttlMs) {
                records.delete(opId);
            }
        }
        if (records.size > limit) {
            const terminal = [...records.values()]
                .filter((record) => record.state !== 'pending')
                .sort((a, b) => a.createdAt - b.createdAt);
            for (const record of terminal) {
                if (records.size <= limit) break;
                records.delete(record.opId);
            }
        }
    };

    const start = (input: { opId: string; kind: string; scope: string }): OpRecord => {
        prune();
        const record: OpRecord = {
            opId: input.opId,
            kind: input.kind,
            scope: input.scope,
            state: 'pending',
            createdAt: now(),
        };
        records.set(input.opId, record);
        // 加完再 prune 一次：新加这条也要受上限（软上限 —— 全是 pending 时不动）
        prune();
        return record;
    };

    const settle = (opId: string, outcome: OpOutcome): boolean => {
        const record = records.get(opId);
        if (record === undefined) return false;
        record.state = outcome.state;
        record.endedAt = now();
        if (outcome.result !== undefined) record.result = outcome.result;
        if (outcome.error !== undefined) record.error = outcome.error;
        return true;
    };

    const settleFirst = (input: {
        kind: string;
        scope: string;
        outcome: OpOutcome;
    }): OpRecord | undefined => {
        let picked: OpRecord | undefined;
        for (const record of records.values()) {
            if (record.state !== 'pending' || record.kind !== input.kind || record.scope !== input.scope) continue;
            if (picked === undefined || record.createdAt < picked.createdAt) picked = record;
        }
        if (picked === undefined) return undefined;
        settle(picked.opId, input.outcome);
        return picked;
    };

    return {
        start,
        settle,
        settleFirst,
        get: (opId) => records.get(opId),
        list: () => [...records.values()],
        reset: () => records.clear(),
    };
}
