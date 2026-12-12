// turns-index.ts —— 「房间 → 轮次」的索引读端（`api.chat.turns` 的真源）。
//
// 为什么读 `turns` 表而不是扫 `log/trace` 骨架（2026-12-12 用户裁）：
//   · trace 只留两天、会被采样、属性还有预算 —— 拿观测数据当「这个房间有哪些轮」的索引
//     是本末倒置（#74 原话：「我现在找 turnId 只能翻 trace jsonl 或会话表，很痛」）；
//   · `turns` 表本来就是会话/房间域自己的账：一行一轮、`entity_id` 就是房间 id，
//     还开着的轮（`ended_at IS NULL`）与收尾的轮同一张表，随房间活到底。
// 判据是「一个域的方法只读自己的真源，跨域拼接交给调用方」—— 所以这里**不碰** span、
// 不碰正文仓；`traces.series` 也不内嵌用量（用量读 `usage.byTurn`）。
//
// 与 `usage.ts` 的分工：那个按桶算钱（`usage.summary`），这里只回答「这个房间最近哪几轮」；
// 两者读同一张表的不同列，数字口径因此天然一致。

import type { DatabaseSync } from 'node:sqlite';

/** 一轮在索引里长什么样：够调用方「先选轮次，再点开」（`traces.turn` / `usage.byTurn` 都认 turnId） */
export interface RoomTurnRow {
    /** 轮次 id（`turn-xxxx`） */
    turnId: string;
    /** 这一轮属于哪个 bot（同一个轮号可能被多个 bot 各跑一遍，所以索引按 bot 一行） */
    botId: string;
    /** 房间内的轮号（同一 bot 递增）：给人看的稳定序号 */
    turn: number;
    /** 开始时刻（毫秒）；那一轮连开始时刻都没报时缺席（不造 0 冒充时间） */
    at?: number;
    /** 结束时刻（毫秒）；缺省 = 这一轮还开着 */
    endedAt?: number;
    /** 这一轮跑完了没有（`ended_at IS NULL` = 开着） */
    open: boolean;
    /** 步数（收尾时落在 `reason.steps`；缺省 = 还开着 / 老数据没记） */
    steps?: number;
}

/** 缺省取几轮：与 `traces.turns` 同一个口径（再多也不是人一次看得完的） */
export const DEFAULT_ROOM_TURNS = 20;
/** 上限：索引是给人挑的，不是导出用 */
const MAX_ROOM_TURNS = 500;

/** 把调用方给的 limit 收进可用范围（`roomTurns` / `usage.byTurn` 共用同一个口径） */
export function clampTurnLimit(limit: number | undefined): number {
    if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_ROOM_TURNS;
    return Math.max(1, Math.min(Math.floor(limit), MAX_ROOM_TURNS));
}

/**
 * 这个房间最近的轮次（新 → 旧）。
 *
 * 排序用「开始时刻，缺省用结束时刻」—— 开着的轮只有开始时刻，按结束时刻排会把它们
 * 挤到最后（那是刚发生的一轮）。同刻时按轮号倒序兜底。
 */
export function roomTurns(db: DatabaseSync, query: { roomId: string; limit?: number }): RoomTurnRow[] {
    const rows = db
        .prepare(
            'SELECT turn_id, bot_id, turn, started_at, ended_at, reason FROM turns ' +
                'WHERE entity_id = ? ' +
                'ORDER BY COALESCE(started_at, ended_at) DESC, turn DESC, bot_id ASC LIMIT ?',
        )
        .all(query.roomId, clampTurnLimit(query.limit)) as unknown as Array<Record<string, unknown>>;
    return rows.map(rowOf);
}

function rowOf(row: Record<string, unknown>): RoomTurnRow {
    const startedAt = row['started_at'] === null ? undefined : Number(row['started_at']);
    const endedAt = row['ended_at'] === null ? undefined : Number(row['ended_at']);
    const at = startedAt ?? endedAt;
    const steps = stepsOf(row['reason']);
    return {
        turnId: String(row['turn_id']),
        botId: String(row['bot_id']),
        turn: Number(row['turn']),
        ...(at === undefined ? {} : { at }),
        ...(endedAt === undefined ? {} : { endedAt }),
        open: endedAt === undefined,
        ...(steps === undefined ? {} : { steps }),
    };
}

/** `reason` 是整包 JSON（`TurnEndReason`）；步数在 `.steps`，没记就缺席 */
function stepsOf(reason: unknown): number | undefined {
    if (typeof reason !== 'string' || reason === '') return undefined;
    try {
        const parsed = JSON.parse(reason) as unknown;
        if (parsed === null || typeof parsed !== 'object') return undefined;
        const steps = (parsed as Record<string, unknown>)['steps'];
        return typeof steps === 'number' && Number.isFinite(steps) ? steps : undefined;
    } catch {
        // 坏一行不该让整份索引读不出来（与日志解析同一个态度）
        return undefined;
    }
}
