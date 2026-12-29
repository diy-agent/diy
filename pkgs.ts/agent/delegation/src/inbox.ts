// inbox.ts —— 最小可审回执 / inbox：写回执（幂等 eventId）+ 增量读 + 等 inbox（不扫子账本、不占模型轮次）。
import type {
    DelegationEventInput,
    DelegationEventRow,
    DelegationReviewState,
    DelegationRow,
    DelegationStorePort,
} from './store.js';

export interface DelegationInboxDeps {
    store: DelegationStorePort;
    now?: () => number;
    newEventId?: () => string;
    /** 给父房间的通知（组合根注入；缺省不通知） */
    notifyParent?: (input: {
        delegation: DelegationRow;
        event: DelegationEventRow;
        text: string;
    }) => void | Promise<void>;
}

export interface DelegationReceiptInput {
    delegation: DelegationRow;
    kind: string;
    replyTo?: string | null;
    artifactVersion?: number | null;
    data?: Record<string, unknown> | null;
    /** 幂等键（同一事件重发不重复落行）；缺省自动生成 */
    eventId?: string;
    /** 本次事件要同步落到的下一个评审态（与事件同事务；事件幂等命中时不改） */
    reviewState?: DelegationReviewState;
}

export interface DelegationInbox {
    receipt(input: DelegationReceiptInput): Promise<{ event: DelegationEventRow; created: boolean }>;
    list(input: {
        parentTaskId: string;
        sinceSeq?: number;
        delegationId?: string;
        limit?: number;
    }): Promise<DelegationEventRow[]>;
    wait(input: {
        parentTaskId: string;
        sinceSeq?: number;
        timeoutMs?: number;
        signal?: AbortSignal;
    }): Promise<{ timedOut: boolean; events: DelegationEventRow[]; nextSeq: number }>;
}

const POLL_MS = 50;

export function createDelegationInbox(deps: DelegationInboxDeps): DelegationInbox {
    const now = deps.now ?? ((): number => Date.now());
    let seq = 0;
    const newEventId = (): string => {
        seq += 1;
        return `evt-${now().toString(36)}-${String(seq)}`;
    };
    /** 进程内唤醒：新回执进来时叫醒 waitInbox（不轮询数据库也行，兜底靠 POLL_MS） */
    const wakers = new Set<() => void>();
    const wake = (): void => {
        for (const fn of [...wakers]) fn();
    };

    const receipt: DelegationInbox['receipt'] = async (input) => {
        const eventId = input.eventId ?? newEventId();
        const eventInput: DelegationEventInput = {
            eventId,
            delegationId: input.delegation.id,
            parentTaskId: input.delegation.parentTaskId,
            kind: input.kind,
            replyTo: input.replyTo ?? null,
            artifactVersion: input.artifactVersion ?? null,
            attempt: input.delegation.attempt,
            at: now(),
            data: input.data ?? null,
            ...(input.reviewState === undefined ? {} : { reviewState: input.reviewState }),
        };
        const { row, created } = await deps.store.appendDelegationEvent(eventInput);
        if (created) wake();
        return { event: row, created };
    };

    const list: DelegationInbox['list'] = async (input) => {
        const filter: {
            parentTaskId?: string;
            delegationId?: string;
            sinceSeq?: number;
            limit?: number;
        } = { parentTaskId: input.parentTaskId };
        if (input.delegationId !== undefined) filter.delegationId = input.delegationId;
        if (input.sinceSeq !== undefined) filter.sinceSeq = input.sinceSeq;
        if (input.limit !== undefined) filter.limit = input.limit;
        return await deps.store.listDelegationEvents(filter);
    };

    const wait: DelegationInbox['wait'] = async (input) => {
        const sinceSeq = input.sinceSeq ?? 0;
        const deadline = input.timeoutMs === undefined ? undefined : now() + input.timeoutMs;
        for (;;) {
            const events = await list({ parentTaskId: input.parentTaskId, sinceSeq });
            if (events.length > 0) {
                return { timedOut: false, events, nextSeq: events.at(-1)?.seq ?? sinceSeq };
            }
            if (input.signal?.aborted === true) {
                return { timedOut: true, events: [], nextSeq: sinceSeq };
            }
            if (deadline !== undefined && now() >= deadline) {
                return { timedOut: true, events: [], nextSeq: sinceSeq };
            }
            await new Promise<void>((resolve) => {
                let done = false;
                const finish = (): void => {
                    if (done) return;
                    done = true;
                    wakers.delete(finish);
                    if (timer !== undefined) clearTimeout(timer);
                    input.signal?.removeEventListener('abort', finish);
                    resolve();
                };
                const timer = setTimeout(finish, POLL_MS);
                wakers.add(finish);
                input.signal?.addEventListener('abort', finish, { once: true });
            });
        }
    };

    return { receipt, list, wait };
}
