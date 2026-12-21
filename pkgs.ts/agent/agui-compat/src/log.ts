// log.ts —— AG-UI 事件账本（seq + 断线重放/续流用）。
//
// 研究回馈（吐槽调研 dev.to 踩坑 #1 / 批 3 报告 §5）：「Reconnect is not a protocol guarantee」
// —— AG-UI 协议**不保证**重连与重放；断线后客户端手里可能只有半截消息（没有 END、没有 RUN_FINISHED）。
// diy 的 WS 绑定里「连接断开 / rpc cancel 帧 = 截断」，所以补洞得自己做：
//   · 每条 `agui.run` 输出的事件都编一个**按线程单调递增的 seq**（放 `metadata.diy.seq`；
//     AG-UI 的 BaseEvent 允许 metadata，标准客户端看不见 `diy` 里的东西也不受影响）；
//   · 最近的事件留在**进程内账本**里（有界 LRU），客户端可经 `agui.replay({threadId, fromSeq})` 重放；
//   · `agui.snapshot` 返回 `aguiSeq`（该线程最新 seq）供对账：先拿快照修全量，再从 aguiSeq 之后续。
//
// 边界（诚实）：这是**内存**账本——进程重启 / 多实例不共享；跨进程重放要把账本换成 store
// （与批 3 报告「存储是另一条线」一致）。满出去的旧事件由 `agui.snapshot` 兜底。

import type { AguiEvent } from './agui-types';

export interface AguiEventLogOptions {
    /** 每条线程最多留多少条事件（先进先出淘汰；缺省 500） */
    maxEventsPerThread?: number;
    /** 最多留多少条线程的账本（LRU 淘汰；缺省 100） */
    maxThreads?: number;
}

export interface AguiEventLog {
    /** 记一条事件并给它按线程递增的 seq（返回带 `metadata.diy.seq` 的副本；不改原对象） */
    append(threadId: string, event: AguiEvent): AguiEvent;
    /** 该线程 seq > fromSeq 的事件（升序；fromSeq 缺省 0 = 全部还在账本里的） */
    since(threadId: string, fromSeq?: number): AguiEvent[];
    /** 该线程最新一条事件的 seq（还没事件 / 账本被 LRU 淘汰 = 0） */
    lastSeq(threadId: string): number;
    /** 扔掉账本（单线程 / 全部；测试与清理用） */
    clear(threadId?: string): void;
}

/** 取一条 AG-UI 事件上的 diy seq（没有 = undefined） */
export function aguiSeqOf(event: AguiEvent): number | undefined {
    const meta = (event as { metadata?: unknown }).metadata;
    if (meta === null || typeof meta !== 'object') return undefined;
    const diy = (meta as Record<string, unknown>)['diy'];
    if (diy === null || typeof diy !== 'object') return undefined;
    const seq = (diy as Record<string, unknown>)['seq'];
    return typeof seq === 'number' ? seq : undefined;
}

export function createAguiEventLog(options: AguiEventLogOptions = {}): AguiEventLog {
    const maxEvents = Math.max(1, options.maxEventsPerThread ?? 500);
    const maxThreads = Math.max(1, options.maxThreads ?? 100);
    /** 线程 → { 最新 seq, 有界事件队列（seq 升序） }；Map 插入序 = LRU 序 */
    const threads = new Map<string, { seq: number; events: AguiEvent[] }>();

    const touch = (threadId: string): { seq: number; events: AguiEvent[] } => {
        let entry = threads.get(threadId);
        if (entry === undefined) {
            entry = { seq: 0, events: [] };
        } else {
            // LRU：移到队尾（重新插入）
            threads.delete(threadId);
        }
        threads.set(threadId, entry);
        while (threads.size > maxThreads) {
            const oldest = threads.keys().next().value;
            if (oldest === undefined) break;
            threads.delete(oldest);
        }
        return entry;
    };

    return {
        append(threadId, event) {
            const entry = touch(threadId);
            entry.seq += 1;
            const meta = (event as { metadata?: Record<string, unknown> }).metadata;
            const prevDiy =
                meta !== undefined && meta !== null && typeof meta['diy'] === 'object' && meta['diy'] !== null
                    ? (meta['diy'] as Record<string, unknown>)
                    : {};
            const withSeq = {
                ...event,
                metadata: { ...meta, diy: { ...prevDiy, seq: entry.seq } },
            } as AguiEvent;
            entry.events.push(withSeq);
            if (entry.events.length > maxEvents) entry.events.splice(0, entry.events.length - maxEvents);
            return withSeq;
        },
        since(threadId, fromSeq: number) {
            const entry = threads.get(threadId);
            if (entry === undefined) return [];
            return entry.events.filter((event) => (aguiSeqOf(event) ?? 0) > fromSeq);
        },
        lastSeq(threadId) {
            return threads.get(threadId)?.seq ?? 0;
        },
        clear(threadId) {
            if (threadId === undefined) threads.clear();
            else threads.delete(threadId);
        },
    };
}
