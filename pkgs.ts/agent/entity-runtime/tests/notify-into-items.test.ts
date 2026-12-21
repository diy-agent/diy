// notify-into-items.test.ts —— 存量机器事件的 notify 补到 item 上（2026-12-09）。
//
// 为什么：`notify` 决定这条消息进模型信封时落 `notify:` 段还是 `chat:` 段。
// 「账本新增了一条需求」配成 chat，模型会读成「用户叫我加一条需求」并真的去开工。
//
// 实测生产库：item 带 notify 的 **0 条**，entry 带 notify 的 **145 条**（journal 70 / requirements 74）。
// 读端要从 items 重建 room_entries 之前，必须先把这 145 条补上。
//
// 四条判据：
//   ① 按 messageId 把 notify 写进对应 item
//   ② 幂等：再跑一次不重复写
//   ③ 已经有的（新代码跑出来的）不动
//   ④ 没有对应 item 的条目跳过，不报错

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrations } from '@diy-agent/migration';

let dir = '';
let db: DatabaseSync;

const migration = migrations.find((item) => item.id === 'notify-into-items');

function runtime(): Parameters<NonNullable<typeof migration>['up']>[0] {
    return {
        db,
        hasTable: (name: string) =>
            db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined,
        log: () => undefined,
    } as unknown as Parameters<NonNullable<typeof migration>['up']>[0];
}

function seed(): void {
    db.exec(`
        CREATE TABLE room_entries (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, entry TEXT NOT NULL
        );
        CREATE TABLE entity_items (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_id TEXT NOT NULL, item TEXT NOT NULL, at INTEGER NOT NULL
        );
    `);
    // 两条 say：一条带 notify（有对应 item），一条带 notify（无对应 item），
    // 再加一条 item 已经自带 notify 的（新代码形状）
    const insertEntry = db.prepare('INSERT INTO room_entries (entity_id, seq, at, entry) VALUES (?,?,?,?)');
    insertEntry.run('chat:a', 1, 1000, JSON.stringify({ kind: 'say', messageId: 'u-1', text: '账本新增', notify: { kind: 'requirements', text: '账本新增：x' } }));
    insertEntry.run('chat:a', 2, 2000, JSON.stringify({ kind: 'say', messageId: 'u-orphan', text: '没有 item', notify: { kind: 'journal', text: '日志' } }));
    insertEntry.run('chat:a', 3, 3000, JSON.stringify({ kind: 'say', messageId: 'u-3', text: '已经带了', notify: { kind: 'requirements', text: '新的' } }));

    const insertItem = db.prepare('INSERT INTO entity_items (entity_id, item, at) VALUES (?,?,?)');
    insertItem.run('chat:a', JSON.stringify({ id: 'u-1', type: 'chat', data: { text: '账本新增' } }), 1000);
    insertItem.run('chat:a', JSON.stringify({ id: 'u-3', type: 'chat', data: { text: '已经带了' }, notify: { kind: 'requirements', text: '旧的' } }), 3000);
}

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy2-notify-'));
    db = new DatabaseSync(join(dir, 'diy2.db'));
});

afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
});

function itemOf(id: string): Record<string, unknown> | undefined {
    const row = db
        .prepare("SELECT item FROM entity_items WHERE json_extract(item,'$.id') = ?")
        .get(id) as { item: string } | undefined;
    return row === undefined ? undefined : (JSON.parse(row.item) as Record<string, unknown>);
}

describe('notify-into-items 迁移', () => {
    it('按 messageId 把 notify 写进对应 item', async () => {
        seed();
        expect(migration).toBeDefined();
        if (migration === undefined) return;
        const rt = runtime();
        expect(migration.plan.rows(rt)).toBe(1); // 只有 u-1 需要补（u-3 已有，u-orphan 无 item）
        migration.up(rt);

        expect(itemOf('u-1')?.['notify']).toEqual({ kind: 'requirements', text: '账本新增：x' });
        expect(migration.done(rt)).toBe(true);
    });

    it('幂等：再跑一次不重复写、也不会覆盖已有值', async () => {
        seed();
        const rt = runtime();
        migration?.up(rt);
        expect(migration?.plan.rows(rt)).toBe(0);
        migration?.up(rt);
        // 已有的（u-3）保持原值，没被 entry 上的覆盖
        expect(itemOf('u-3')?.['notify']).toEqual({ kind: 'requirements', text: '旧的' });
        expect(itemOf('u-1')?.['notify']).toEqual({ kind: 'requirements', text: '账本新增：x' });
    });

    it('没有对应 item 的条目跳过，不报错也不写', async () => {
        seed();
        const rt = runtime();
        expect(() => migration?.up(rt)).not.toThrow();
        expect(itemOf('u-orphan')).toBeUndefined();
    });
});
