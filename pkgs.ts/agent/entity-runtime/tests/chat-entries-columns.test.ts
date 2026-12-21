// chat-entries-columns.test.ts —— 118：chat_entries 从 item JSON 提列 + entity_id→chat_id。
import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';

import { migration } from '../../../core/migration/src/118-chat-entries-columns';
import type { MigrationRuntime } from '@diy-agent/migration';
import { openTestStore } from './test-store';

describe('chat_entries 提列（迁移 118）', () => {
    it('appendItem 写列：item_id/type/scope/status/turn/turn_id/author_*；同 id 重复不报错', async () => {
        const store = openTestStore(':memory:');
        const item = (id: string, extra: Record<string, unknown> = {}) => ({
            id,
            seq: 0,
            turn: 2,
            turnId: 't-2',
            type: 'chat' as const,
            at: 123,
            status: 'done' as const,
            author: { id: 'human:我', name: '我', color: '#000', role: 'human' as const },
            data: { text: `hi ${id}` },
            ...extra,
        });
        store.appendItem('task-a', item('u-1') as never);
        store.appendItem('task-a', item('u-2', { scope: 'trace' }) as never);
        // 重复 id 不触发唯一约束（历史有 err-1 / c-turn-… 这类复用 id）；按 id 查返回两行
        store.appendItem('task-a', item('u-1') as never);
        expect(store.itemsByIds(['u-1']).length).toBe(2);

        const rows = store.db
            .prepare(
                'SELECT chat_id, item_id, type, scope, status, turn, turn_id, author_id, author_role FROM chat_entries ORDER BY seq',
            )
            .all() as Array<Record<string, unknown>>;
        expect(rows).toEqual([
            {
                chat_id: 'task-a', item_id: 'u-1', type: 'chat', scope: 'public', status: 'done',
                turn: 2, turn_id: 't-2', author_id: 'human:我', author_role: 'human',
            },
            {
                chat_id: 'task-a', item_id: 'u-2', type: 'chat', scope: 'trace', status: 'done',
                turn: 2, turn_id: 't-2', author_id: 'human:我', author_role: 'human',
            },
            {
                chat_id: 'task-a', item_id: 'u-1', type: 'chat', scope: 'public', status: 'done',
                turn: 2, turn_id: 't-2', author_id: 'human:我', author_role: 'human',
            },
        ]);
    });

    it('老表回填：room→public、notice job-done→self、缺字段行留 NULL', async () => {
        const db = new DatabaseSync(':memory:');
        db.exec(`
            CREATE TABLE chat_entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, item TEXT NOT NULL, at INTEGER NOT NULL);
            CREATE INDEX chat_entries_chat_seq ON chat_entries(entity_id, seq);
        `);
        const insert = db.prepare('INSERT INTO chat_entries (entity_id, item, at) VALUES (?,?,?)');
        insert.run('task-a', JSON.stringify({ id: 'u-old', type: 'chat', scope: 'room', status: 'done', turn: 3, turnId: 't3', author: { id: 'human:我', role: 'human' }, at: 1, data: { text: '老消息' } }), 1);
        insert.run('task-a', JSON.stringify({ id: 'n-1', type: 'notice', status: 'done', at: 2, data: { kind: 'job-done', text: '作业完了' } }), 2);
        insert.run('task-a', JSON.stringify({ id: 'c-old', type: 'chat', at: 3 }), 3);
        insert.run('task-a', JSON.stringify({ id: 't-1', type: 'tool', at: 4, data: { name: 'bash', state: 'ok' } }), 4);
        insert.run('task-a', JSON.stringify({ id: 'r-1', type: 'reasoning', at: 5, data: { text: '想了想', chars: 3 } }), 5);
        insert.run('task-a', JSON.stringify({ id: 'e-1', type: 'error', at: 6, data: { message: '炸了' } }), 6);
        insert.run('task-a', JSON.stringify({ id: 'n-2', type: 'notice', at: 7, data: { kind: 'compact-request', text: '要压缩' } }), 7);
        insert.run('task-a', JSON.stringify({ id: 'n-3', type: 'notice', at: 8, data: { kind: 'stalled', text: '卡了' } }), 8);

        const rt: MigrationRuntime = {
            db,
            hasTable: (name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined,
            transaction: (fn) => fn(),
            log: () => undefined,
        };
        expect(migration.done(rt)).toBe(false);
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);

        const rows = db
            .prepare('SELECT chat_id, item_id, type, scope, status, turn, turn_id, author_id, author_role FROM chat_entries ORDER BY seq')
            .all() as Array<Record<string, unknown>>;
        expect(rows).toEqual([
            { chat_id: 'task-a', item_id: 'u-old', type: 'chat', scope: 'public', status: 'done', turn: 3, turn_id: 't3', author_id: 'human:我', author_role: 'human' },
            { chat_id: 'task-a', item_id: 'n-1', type: 'notice', scope: 'self', status: 'done', turn: null, turn_id: null, author_id: null, author_role: null },
            { chat_id: 'task-a', item_id: 'c-old', type: 'chat', scope: 'public', status: null, turn: null, turn_id: null, author_id: null, author_role: null },
            { chat_id: 'task-a', item_id: 't-1', type: 'tool', scope: 'trace', status: null, turn: null, turn_id: null, author_id: null, author_role: null },
            { chat_id: 'task-a', item_id: 'r-1', type: 'reasoning', scope: 'trace', status: null, turn: null, turn_id: null, author_id: null, author_role: null },
            { chat_id: 'task-a', item_id: 'e-1', type: 'error', scope: 'ui', status: null, turn: null, turn_id: null, author_id: null, author_role: null },
            { chat_id: 'task-a', item_id: 'n-2', type: 'notice', scope: 'self', status: null, turn: null, turn_id: null, author_id: null, author_role: null },
            { chat_id: 'task-a', item_id: 'n-3', type: 'notice', scope: 'ui', status: null, turn: null, turn_id: null, author_id: null, author_role: null },
        ]);
        const idx = (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='chat_entries' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
        expect(idx).toContain('chat_entries_item_id');
        expect(idx).toContain('chat_entries_author_seq');
        const seqIdx = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='chat_entries_chat_seq'").get() as { sql: string };
        expect(seqIdx.sql).toContain('(chat_id, seq)');
        db.close();
    });
});
