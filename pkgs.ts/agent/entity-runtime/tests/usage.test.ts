// usage.test.ts —— 用量花费聚合的纯 SQL 语义（分桶 / 无价轮 / 范围过滤）。
//
// 不碰 openStore（那是全 schema）：这里只建 `turn_settlements` 一张表 —— 被测的是
// 聚合 SQL 的口径本身，表建得越简单，失败时越能一眼看懂是哪条口径错了。

import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { usageSummary } from '../src/usage';

function freshDb(): DatabaseSync {
    const db = new DatabaseSync(':memory:');
    db.exec(`
        CREATE TABLE turn_settlements (
            entity_id TEXT NOT NULL,
            bot_id TEXT NOT NULL,
            turn INTEGER NOT NULL,
            started_at INTEGER,
            ended_at INTEGER,
            usage TEXT,
            cost REAL,
            pricing TEXT
        );
    `);
    return db;
}

interface Row {
    entity: string;
    turn: number;
    at: number;
    usage?: { inputTokens: number; outputTokens: number; cacheReadTokens?: number };
    cost?: number;
    model?: string;
}

function insert(db: DatabaseSync, row: Row): void {
    db.prepare(
        'INSERT INTO turn_settlements (entity_id, bot_id, turn, started_at, ended_at, usage, cost, pricing) VALUES (?,?,?,?,?,?,?,?)',
    ).run(
        row.entity,
        `bot-${row.entity}`,
        row.turn,
        row.at,
        row.at,
        row.usage === undefined ? null : JSON.stringify(row.usage),
        row.cost ?? null,
        row.cost === undefined ? null : JSON.stringify({ modelId: row.model ?? 'm1' }),
    );
}

const at = (day: number, hour: number): number => new Date(2026, 10, day, hour).getTime();

describe('usageSummary', () => {
    it('按天分桶：金额、轮数、四个 token 桶各自求和', () => {
        const db = freshDb();
        insert(db, { entity: 'r1', turn: 1, at: at(29, 10), usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 40 }, cost: 0.5 });
        insert(db, { entity: 'r1', turn: 2, at: at(29, 22), usage: { inputTokens: 200, outputTokens: 20 }, cost: 1.5 });
        insert(db, { entity: 'r2', turn: 1, at: at(30, 9), usage: { inputTokens: 50, outputTokens: 5 }, cost: 0.25 });

        const summary = usageSummary(db, { groupBy: 'day' });

        expect(summary.buckets.map((bucket) => bucket.key).sort()).toEqual(['2026-11-29', '2026-11-30']);
        const day29 = summary.buckets.find((bucket) => bucket.key === '2026-11-29');
        expect(day29?.cost).toBeCloseTo(2, 10);
        expect(day29?.turns).toBe(2);
        expect(day29?.inputTokens).toBe(300);
        expect(day29?.outputTokens).toBe(30);
        expect(day29?.cacheReadTokens).toBe(40);
        expect(summary.total.cost).toBeCloseTo(2.25, 10);
        expect(summary.total.turns).toBe(3);
    });

    it('无价轮单列，不当 0 —— 有轮但一毛钱不算出来，total.turns 与 unpricedTurns 要同时为真', () => {
        const db = freshDb();
        insert(db, { entity: 'r1', turn: 1, at: at(30, 9), usage: { inputTokens: 10, outputTokens: 1 }, cost: 0.1 });
        insert(db, { entity: 'r1', turn: 2, at: at(30, 10), usage: { inputTokens: 20, outputTokens: 2 } });

        const summary = usageSummary(db, { groupBy: 'day' });

        expect(summary.total.turns).toBe(2);
        expect(summary.total.unpricedTurns).toBe(1);
        expect(summary.total.cost).toBeCloseTo(0.1, 10);
    });

    it('from / to 是半开区间：from 含、to 不含', () => {
        const db = freshDb();
        insert(db, { entity: 'r1', turn: 1, at: at(29, 10), usage: { inputTokens: 1, outputTokens: 1 }, cost: 0.1 });
        insert(db, { entity: 'r1', turn: 2, at: at(30, 10), usage: { inputTokens: 1, outputTokens: 1 }, cost: 0.2 });

        const summary = usageSummary(db, { from: at(30, 0), to: at(31, 0) });

        expect(summary.total.turns).toBe(1);
        expect(summary.total.cost).toBeCloseTo(0.2, 10);
        expect(summary.from).toBe(at(30, 0));
    });

    it('按模型分桶：pricing 里没有 modelId 的归「(未定价)」，且与无价轮是两件事', () => {
        const db = freshDb();
        insert(db, { entity: 'r1', turn: 1, at: at(30, 9), usage: { inputTokens: 1, outputTokens: 1 }, cost: 0.1, model: 'm1' });
        insert(db, { entity: 'r1', turn: 2, at: at(30, 10), usage: { inputTokens: 1, outputTokens: 1 }, cost: 0.3, model: 'm2' });
        insert(db, { entity: 'r1', turn: 3, at: at(30, 11), usage: { inputTokens: 1, outputTokens: 1 } });

        const summary = usageSummary(db, { groupBy: 'model' });

        const byKey = new Map(summary.buckets.map((bucket) => [bucket.key, bucket]));
        expect(byKey.get('m1')?.cost).toBeCloseTo(0.1, 10);
        expect(byKey.get('m2')?.cost).toBeCloseTo(0.3, 10);
        expect(byKey.get('(未定价)')?.unpricedTurns).toBe(1);
    });

    it('没跑过任何轮：buckets 空、total.turns = 0（与「有轮但没价」区分）', () => {
        const db = freshDb();
        const summary = usageSummary(db);
        expect(summary.buckets).toEqual([]);
        expect(summary.total.turns).toBe(0);
        expect(summary.total.unpricedTurns).toBe(0);
    });
});
