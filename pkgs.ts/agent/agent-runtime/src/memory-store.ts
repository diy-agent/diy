// memory-store.ts —— 内存存储端口：安全模式（无 sqlite / 无文件）的缺省实现。
//
// 进程退就没了；线程按 threadId 分，seq 单调递增（append 时给缺 seq 的条目补号）。

import type { AgentItem, AgentSnapshot } from '@diy-agent/agent-protocol';

import type { AgentStore } from './types';

export function createMemoryStore(): AgentStore {
    const threads = new Map<string, { items: AgentItem[]; state?: Record<string, unknown>; seq: number }>();

    return {
        async load(threadId: string): Promise<AgentSnapshot> {
            const thread = threads.get(threadId);
            if (thread === undefined) return { threadId, seq: 0, items: [], running: false };
            return {
                threadId,
                seq: thread.seq,
                items: [...thread.items],
                ...(thread.state === undefined ? {} : { state: { ...thread.state } }),
                running: false,
            };
        },
        async append(threadId: string, items: readonly AgentItem[]): Promise<void> {
            let thread = threads.get(threadId);
            if (thread === undefined) {
                thread = { items: [], seq: 0 };
                threads.set(threadId, thread);
            }
            for (const item of items) {
                thread.seq += 1;
                thread.items.push(item.seq === undefined ? { ...item, seq: thread.seq } : { ...item });
            }
        },
        async saveState(threadId: string, state: Record<string, unknown>): Promise<void> {
            let thread = threads.get(threadId);
            if (thread === undefined) {
                thread = { items: [], seq: 0 };
                threads.set(threadId, thread);
            }
            thread.state = { ...(thread.state ?? {}), ...state };
        },
        async replace(threadId: string, items: readonly AgentItem[]): Promise<void> {
            const thread = threads.get(threadId) ?? { items: [], seq: 0 };
            let seq = thread.seq;
            for (const item of items) seq = Math.max(seq, item.seq ?? 0);
            threads.set(threadId, {
                items: [...items],
                seq,
                ...(thread.state === undefined ? {} : { state: thread.state }),
            });
        },
        async delete(threadId: string): Promise<void> {
            threads.delete(threadId);
        },
    };
}
