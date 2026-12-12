// turns-index.test.ts —— 「房间 → 轮次」与「一轮一行的用量」两张口的口径。
//
// 为什么不走 openStore（那是全 schema）：这里被测的是两个读端的**口径**，
// 表建得越简单，失败时越能一眼看出是哪条口径错了（与 usage.test.ts 同一个态度）：
//   ① 轮次索引覆盖**开着的轮**（`ended_at IS NULL`）—— 那是「刚刚这一轮」；
//   ② 索引按时间倒序、`limit` 生效，`steps` 从 `reason.steps` 取（老数据没有就缺席）；
//   ③ 用量只取**已结算**的轮，且同一轮的数与 `usageSummary` 对得上（同一张表、同一列）。

import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { roomTurns } from '../src/turns-index';
import { usageByTurn, usageSummary } from '../src/usage';

/** 只建 `turns` 一张表：两个读端都只读它（见两个模块的文件头） */
function freshDb(): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE turns (
            entity_id TEXT NOT NULL,
            turn_id TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            turn INTEGER NOT NULL,
            started_at INTEGER,
            ended_at INTEGER,
            usage TEXT,
            model_key TEXT,
            cost REAL,
            pricing TEXT,
            tool_calls INTEGER,
            reason TEXT,
            retries TEXT,
            PRIMARY KEY (entity_id, turn_id, bot_id)
        );
    `);
    return db;
}

interface Row {
    room: string;
    turnId: string;
    turn: number;
    at: number;
    /** 缺省 = 这一轮还开着 */
    endedAt?: number;
    bot?: string;
    usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number; cacheWriteTokens?: number };
    cost?: number;
    model?: string;
    /** 收尾结论（整包 `TurnEndReason`）；`steps` 在它里面 */
    reason?: Record<string, unknown>;
}

function insert(db: DatabaseSync, row: Row): void {
    db.prepare(
        'INSERT INTO turns (entity_id, turn_id, bot_id, turn, started_at, ended_at, usage, model_key, cost, reason) ' +
            'VALUES (?,?,?,?,?,?,?,?,?,?)',
    ).run(
        row.room,
        row.turnId,
        row.bot ?? `bot-${row.room}`,
        row.turn,
        row.at,
        row.endedAt ?? null,
        row.usage === undefined ? null : JSON.stringify(row.usage),
        row.model ?? null,
        row.cost ?? null,
        row.reason === undefined ? null : JSON.stringify(row.reason),
    );
}

const at = (minute: number): number => new Date(2026, 11, 12, 10, minute).getTime();

describe('roomTurns（房间 → 轮次索引）', () => {
    it('新→旧、按房间过滤、limit 生效', () => {
        const db = freshDb();
        insert(db, { room: 'r1', turnId: 'turn-a', turn: 1, at: at(1), endedAt: at(2) });
        insert(db, { room: 'r1', turnId: 'turn-b', turn: 2, at: at(3), endedAt: at(4) });
        insert(db, { room: 'r2', turnId: 'turn-x', turn: 1, at: at(9), endedAt: at(10) });
        expect(roomTurns(db, { roomId: 'r1' }).map((row) => row.turnId)).toEqual(['turn-b', 'turn-a']);
        expect(roomTurns(db, { roomId: 'r1', limit: 1 }).map((row) => row.turnId)).toEqual(['turn-b']);
        // 别的房间的轮次一条都不能漏进来
        expect(roomTurns(db, { roomId: 'r1' }).every((row) => row.turnId !== 'turn-x')).toBe(true);
    });

    it('开着的轮也在索引里（那是「刚刚这一轮」），且排在已收尾的前面', () => {
        const db = freshDb();
        insert(db, { room: 'r1', turnId: 'turn-done', turn: 1, at: at(1), endedAt: at(2) });
        insert(db, { room: 'r1', turnId: 'turn-live', turn: 2, at: at(5) });
        const rows = roomTurns(db, { roomId: 'r1' });
        expect(rows.map((row) => row.turnId)).toEqual(['turn-live', 'turn-done']);
        expect(rows[0]).toMatchObject({ open: true, at: at(5) });
        expect(rows[1]).toMatchObject({ open: false, endedAt: at(2) });
    });

    it('steps 从 reason.steps 取；没记 / 坏 JSON 就缺席（不造 0）', () => {
        const db = freshDb();
        insert(db, {
            room: 'r1',
            turnId: 'turn-steps',
            turn: 1,
            at: at(1),
            endedAt: at(2),
            reason: { type: 'completed', steps: 7 },
        });
        insert(db, { room: 'r1', turnId: 'turn-noreason', turn: 2, at: at(3), endedAt: at(4) });
        db.prepare('UPDATE turns SET reason = ? WHERE turn_id = ?').run('{坏行', '"turn-noreason"');
        const rows = roomTurns(db, { roomId: 'r1' });
        expect(rows[0]?.steps).toBeUndefined();
        expect(rows[1]?.steps).toBe(7);
    });

    it('同一个轮号被多个 bot 各跑一遍 = 索引里各一行（用 botId 区分）', () => {
        const db = freshDb();
        insert(db, { room: 'r1', turnId: 'turn-1', turn: 1, at: at(1), endedAt: at(2), bot: 'bot-a' });
        insert(db, { room: 'r1', turnId: 'turn-1', turn: 1, at: at(1), endedAt: at(2), bot: 'bot-b' });
        expect(roomTurns(db, { roomId: 'r1' }).map((row) => row.botId)).toEqual(['bot-a', 'bot-b']);
    });
});

describe('usageByTurn（一轮一行的用量）', () => {
    it('只取已结算的轮；缓存命中率 = cacheRead / input（百分比）', () => {
        const db = freshDb();
        insert(db, {
            room: 'r1',
            turnId: 'turn-a',
            turn: 1,
            at: at(1),
            endedAt: at(2),
            usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 900, cacheWriteTokens: 50 },
            cost: 0.0123,
            model: 'm1',
        });
        insert(db, { room: 'r1', turnId: 'turn-live', turn: 2, at: at(5) });
        const { rows, note } = usageByTurn(db, { roomId: 'r1' });
        expect(note).toBeUndefined();
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
            turnId: 'turn-a',
            roomId: 'r1',
            inputTokens: 1000,
            outputTokens: 200,
            cacheReadTokens: 900,
            cacheWriteTokens: 50,
            cacheHit: 90,
            cost: 0.0123,
            modelKey: 'm1',
            at: at(2),
        });
    });

    it('上游没报缓存桶时 cacheHit 缺席（不按 0 冒充「一次没命中」）', () => {
        const db = freshDb();
        insert(db, {
            room: 'r1',
            turnId: 'turn-a',
            turn: 1,
            at: at(1),
            endedAt: at(2),
            usage: { inputTokens: 1000, outputTokens: 200 },
        });
        expect(usageByTurn(db, { roomId: 'r1' }).rows[0]?.cacheHit).toBeUndefined();
    });

    it('与 usage.summary 对同一轮的数字一致（token 与金额）', () => {
        const db = freshDb();
        insert(db, {
            room: 'r1',
            turnId: 'turn-a',
            turn: 1,
            at: at(1),
            endedAt: at(2),
            usage: { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 0 },
            cost: 0.01,
        });
        insert(db, {
            room: 'r1',
            turnId: 'turn-b',
            turn: 2,
            at: at(3),
            endedAt: at(4),
            usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 0 },
            cost: 0.005,
        });
        const rows = usageByTurn(db, { roomId: 'r1' }).rows;
        const summary = usageSummary(db, { roomId: 'r1', groupBy: 'room' });
        expect(rows.reduce((sum, row) => sum + row.inputTokens, 0)).toBe(summary.total.inputTokens);
        expect(rows.reduce((sum, row) => sum + row.outputTokens, 0)).toBe(summary.total.outputTokens);
        expect(rows.reduce((sum, row) => sum + (row.cost ?? 0), 0)).toBeCloseTo(summary.total.cost, 10);
        expect(summary.total.turns).toBe(rows.length);
    });

    it('turnId 收紧到那一轮；拿不到时给 note 说清为什么', () => {
        const db = freshDb();
        insert(db, { room: 'r1', turnId: 'turn-a', turn: 1, at: at(1), endedAt: at(2) });
        expect(usageByTurn(db, { roomId: 'r1', turnId: 'turn-a' }).rows).toHaveLength(1);
        expect(usageByTurn(db, { turnId: 'turn-nope' }).note).toContain('turn-nope');
        expect(usageByTurn(db, { roomId: 'room-nope' }).note).toContain('room-nope');
    });
});
