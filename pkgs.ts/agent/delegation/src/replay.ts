// replay.ts —— 委派状态的「重放一致性」纯判定：work_delegation_events 是唯一真源，
// work_delegations.status / summary 是投影缓存（可由事件重放重建）。
//
// 边界（2026-12-25 与 bot集成&API磨合 对齐）：
//   · events（append-only）是真源；行上的 status/summary 只是用于快查的缓存 ——
//     机检保证「事件重放的结果 == 行上缓存」，避免两处漂移；
//   · **委派 settled / reclaimed 不等于子账本收口**：delegation 不查子任务的批 / WorkItem，
//     也不改父WorkItem状态（父WorkItem done 由父 bot 自己标、批的验收归人 / 自动挡）。
import type { DelegationEventRow, DelegationRow, DelegationStatus } from './store.js';

export interface DelegationReplayState {
    /** 由事件可推导出的 status；null = 没有可推导的状态事件（creating / delegate 失败等） */
    status: DelegationStatus | null;
    /** 由事件可推导出的 summary（仅在能推导出状态时非 null 或有意义） */
    summary: string | null;
    /** 是否从事件推导出了状态（false = 行情态不属于事件可推导的范畴） */
    derived: boolean;
}

const SETTLE_KINDS: ReadonlySet<string> = new Set(['settled', 'failed', 'stopped']);

/**
 * 从 events 重放委派当前 attempt 的 status / summary。
 *
 * 规则（按 seq 正序，只取 row.attempt 那一轮的事件）：
 *   · 结算类回执（settled / failed / stopped）→ status = 同名，summary = data.summary；
 *   · reject → status 回 active（summary 不变）；
 *   · reclaimed → 还在 active（或没有更早状态）的记 settled；已是 failed / stopped 的保留原样；
 *   · 其它回执（review-request / blocked / merged / review-approved / merge-authorized）不改 status。
 */
export function replayDelegationStatus(
    row: DelegationRow,
    events: readonly DelegationEventRow[],
): DelegationReplayState {
    const relevant = events
        .filter((event) => event.delegationId === row.id && event.attempt === row.attempt)
        .slice()
        .sort((a, b) => a.seq - b.seq);
    let status: DelegationStatus | null = null;
    let summary: string | null = null;
    for (const event of relevant) {
        if (SETTLE_KINDS.has(event.kind)) {
            status = event.kind as DelegationStatus;
            const data = event.data;
            summary = typeof data?.['summary'] === 'string' ? (data['summary'] as string) : null;
            continue;
        }
        if (event.kind === 'reject') {
            status = 'active';
            continue;
        }
        if (event.kind === 'reclaimed') {
            if (status === null || status === 'active') status = 'settled';
        }
    }
    return { status, summary, derived: status !== null };
}

/** 重放一致性机检：事件推导出的状态 == 行上缓存的 status / summary（无法推导时返回 null 表示跳过） */
export function replayDrift(
    row: DelegationRow,
    events: readonly DelegationEventRow[],
): { status: string; summary: string } | null {
    const replay = replayDelegationStatus(row, events);
    if (!replay.derived) return null;
    const statusOk = replay.status === row.status;
    const summaryOk = replay.summary === row.summary;
    if (statusOk && summaryOk) return null;
    return {
        status: `replay=${replay.status ?? '∅'} row=${row.status}`,
        summary: `replay=${replay.summary ?? '∅'} row=${row.summary ?? '∅'}`,
    };
}
