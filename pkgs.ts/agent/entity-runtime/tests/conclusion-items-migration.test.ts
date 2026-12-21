// conclusion-items-migration.test.ts —— 存量结论补成 item（2026-12-09）。
//
// 这条迁移是 storage-convergence 第 1 步的配套：`room_entries` 要降级成派生视图，
// 但 `conclusion` 在 entity_items 里原本没有对应行（实测生产库 2096 条里
// 856 条连一个 msg-* 段都没有），不补就删表等于丢数据。
//
// 四条判据：
//   ① 每条 conclusion 都补出一条 item，id 规则 = `c-<turnId>-<botId>`
//   ② 补出来的 item 与运行时产出的形状一致（scope='trace'、没有 author）
//   ③ 幂等：再跑一次不重复插
//   ④ 已经有的（新代码跑出来的）不会被再插一条

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrations } from '@diy-agent/migration';

let dir = '';
let db: DatabaseSync;

const migration = migrations.find((item) => item.id === 'conclusion-items');

/** 只建这条迁移需要的两张表（不跑全量 schema —— 那会把 entities 那些也拉进来） */
function seed(conclusions: Array<{ entity: string; botId: string; text: string; turnId: string; turn?: number; at?: number }>): void {
    db.exec(`
        CREATE TABLE room_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_id TEXT NOT NULL,
            seq INTEGER NOT NULL,
            at INTEGER NOT NULL,
            entry TEXT NOT NULL
        );
        CREATE TABLE entity_items (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_id TEXT NOT NULL,
            item TEXT NOT NULL,
            at INTEGER NOT NULL
        );
    `);
    const insert = db.prepare('INSERT INTO room_entries (entity_id, seq, at, entry) VALUES (?,?,?,?)');
    let seq = 0;
    for (const c of conclusions) {
        const at = c.at ?? 1_700_000_000_000;
        insert.run(
            c.entity,
            ++seq,
            at,
            JSON.stringify({ kind: 'conclusion', botId: c.botId, name: 'bot', text: c.text, turn: c.turn ?? 1, turnId: c.turnId, at }),
        );
    }
}

function itemIds(): string[] {
    return (db.prepare("SELECT json_extract(item,'$.id') AS id FROM entity_items").all() as Array<{ id: string }>).map(
        (row) => row.id,
    );
}

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy2-conclusion-items-'));
    db = new DatabaseSync(join(dir, 'diy2.db'));
});

afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
});

describe('conclusion-items 迁移', () => {
    it('每条 conclusion 补出一条 item，id 规则 c-<turnId>-<botId>', async () => {
        seed([
            { entity: 'chat:a', botId: 'bot-1', text: '结论一', turnId: 'turn-1' },
            { entity: 'chat:a', botId: 'bot-1', text: '结论二', turnId: 'turn-2' },
            { entity: 'chat:b', botId: 'bot-2', text: '结论三', turnId: 'turn-1' },
        ]);
        expect(migration).toBeDefined();
        if (migration === undefined) return;

        const runtime = { db, hasTable: (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined, log: () => undefined };
        expect(migration.plan.rows(runtime)).toBe(3);
        migration.up(runtime);

        expect(itemIds().sort()).toEqual(['c-turn-1-bot-1', 'c-turn-1-bot-2', 'c-turn-2-bot-1']);
        expect(migration.done(runtime)).toBe(true);
    });

    it('补出来的 item 与运行时形状一致：scope=trace、没有 author', async () => {
        seed([{ entity: 'chat:a', botId: 'bot-1', text: '一句话结论', turnId: 'turn-9', turn: 3 }]);
        const runtime = { db, hasTable: (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined, log: () => undefined };
        migration?.up(runtime);

        const row = db.prepare('SELECT item FROM entity_items').get() as { item: string };
        const item = JSON.parse(row.item) as Record<string, unknown>;
        expect(item['scope']).toBe('trace');
        expect(item['author']).toBeUndefined();
        expect(item['type']).toBe('chat');
        expect(item['turnId']).toBe('turn-9');
        expect(item['turn']).toBe(3);
        expect(item['source']).toMatchObject({ kind: 'bot', botId: 'bot-1' });
        expect((item['data'] as { text: string }).text).toBe('一句话结论');
    });

    it('幂等：再跑一次不重复插', async () => {
        seed([{ entity: 'chat:a', botId: 'bot-1', text: '只该一条', turnId: 'turn-1' }]);
        const runtime = { db, hasTable: (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined, log: () => undefined };
        migration?.up(runtime);
        const first = itemIds().length;
        expect(first).toBe(1);

        // 再跑一次：done() 已是 true，up 里也按 id 查重，两条路都不该重复
        expect(migration?.plan.rows(runtime)).toBe(0);
        migration?.up(runtime);
        expect(itemIds().length).toBe(first);
    });

    it('已经存在的（新代码跑出来的）不会再加一条', async () => {
        seed([{ entity: 'chat:a', botId: 'bot-1', text: '新代码已经写过', turnId: 'turn-7' }]);
        // 模拟运行时已经落过一条
        db.prepare('INSERT INTO entity_items (entity_id, item, at) VALUES (?,?,?)').run(
            'chat:a',
            JSON.stringify({ id: 'c-turn-7-bot-1', seq: 1, type: 'chat', scope: 'trace', data: { text: '新代码已经写过' } }),
            1_700_000_000_000,
        );
        const runtime = { db, hasTable: (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined, log: () => undefined };
        expect(migration?.plan.rows(runtime)).toBe(0);
        migration?.up(runtime);
        expect(itemIds()).toEqual(['c-turn-7-bot-1']);
    });
});
