// entry-seq-refs.test.ts —— 来源引用加可靠记录身份 entry_seq（#20 / storage-v2 review 后续）。
//
// item.id 历史上有重复（err-1 / c-turn-…），不能当精确行引用；chat_entries.seq 才是
// 唯一行身份。这里钉住三张来源表（deliveries / work_units / work_artifacts）的回填与写入，
// 以及来源引语按 seq 读取（同 id 两条消息也不会串）。
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';
import { migration } from '../../../core/migration/src/123-entry-seq-refs';
import type { MigrationRuntime } from '@diy-agent/migration';
import { requirementBoard, sourceQuotesOf, withSourceQuotes } from '@diy-agent/work';
import { openTestStore } from './test-store';

const chatItem = (id: string, text: string, at = 1) => ({
    id,
    seq: 0,
    turnId: 't1',
    type: 'chat' as const,
    at,
    status: 'done' as const,
    author: { id: 'human:我', name: '我', color: '#000', role: 'human' as const },
    data: { text },
});

describe('来源引用 entry_seq（迁移 123）', () => {
    it('写入：消息行 seq 同步落 deliveries / units / artifacts；来源引语按 seq 取', async () => {
        const store = openTestStore(':memory:');
        try {
            store.saveChat({
                id: 'task:a',
                type: 'task',
                data: { title: 'a', status: 'open', projectId: 'proj:test', dir: null },
                botId: 'bot-a',
            } as never);
            const saved = store.appendItem('task:a', chatItem('u-1', '看看 docs/plan-a.md', 100) as never);
            expect(saved.seq).toBeGreaterThan(0);

            const requirement = store.saveRequirement({
                taskId: 'task:a',
                requirement: '要有导出',
                status: 'open',
                source: saved.id,
            });
            expect(requirement.sourceSeq).toBe(saved.seq);
            expect(store.requirementOf('task:a', requirement.id)?.sourceSeq).toBe(saved.seq);

            const artifacts = store.listArtifacts('task:a');
            expect(artifacts).toHaveLength(1);
            expect(artifacts[0]?.sourceEntrySeq).toBe(saved.seq);

            store.setDelivery({ chatId: 'task:a', messageId: saved.id, botId: 'bot-a', state: 'pending' });
            const d = store.db
                .prepare('SELECT entry_seq FROM chat_deliveries WHERE chat_id = ? AND message_id = ?')
                .get('task:a', saved.id) as { entry_seq: number };
            expect(Number(d.entry_seq)).toBe(saved.seq);

            // itemsBySeqs + sourceQuotesOf（seq 键）→ withSourceQuotes 优先按 seq 贴原话
            const items = store.itemsBySeqs([saved.seq]);
            expect(items.map((item) => item.seq)).toEqual([saved.seq]);
            const board = requirementBoard(store.listRequirements('task:a'));
            expect(board.rows[0]?.sourceSeq).toBe(saved.seq);
            const withQuote = withSourceQuotes(board, sourceQuotesOf(items));
            expect(withQuote.rows[0]?.sourceQuote?.text).toContain('docs/plan-a.md');
        } finally {
            store.db.close();
        }
    });

    it('同 id 两条消息：按 seq 取到的是各自那条（不按重复的 item.id 串）', async () => {
        const store = openTestStore(':memory:');
        try {
            for (const id of ['task:x', 'task:y']) {
                store.saveChat({
                    id,
                    type: 'task',
                    data: { title: id, status: 'open', projectId: 'proj:test', dir: null },
                    botId: `bot-${id}`,
                } as never);
            }
            const first = store.appendItem('task:x', chatItem('dup-1', '第一条', 1) as never);
            store.appendItem('task:y', chatItem('dup-1', '第二条', 2) as never);
            const requirement = store.saveRequirement({
                taskId: 'task:x',
                requirement: 'x 的需求',
                status: 'open',
                source: 'dup-1',
                sourceSeq: first.seq,
            });
            expect(requirement.sourceSeq).toBe(first.seq);
            const board = requirementBoard([requirement]);
            const withQuote = withSourceQuotes(board, sourceQuotesOf(store.itemsBySeqs([first.seq])));
            expect(withQuote.rows[0]?.sourceQuote?.text).toBe('第一条');
        } finally {
            store.db.close();
        }
    });

    it('回填：同房优先；跨房只有唯一匹配才填，不唯一留 NULL', async () => {
        const db = new DatabaseSync(':memory:');
        db.exec(`
            CREATE TABLE chat_entries (seq INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT, item_id TEXT);
            CREATE TABLE chat_deliveries (chat_id TEXT, message_id TEXT);
            CREATE TABLE work_units (task_id TEXT, id TEXT, source_message_id TEXT);
            CREATE TABLE work_artifacts (id TEXT, chat_id TEXT, source_message_id TEXT);
            INSERT INTO chat_entries (seq, chat_id, item_id) VALUES
                (1, 'chat-a', 'u-1'), (2, 'chat-b', 'u-1'), (3, 'chat-a', 'u-2');
            INSERT INTO chat_deliveries (chat_id, message_id) VALUES
                ('chat-a', 'u-1'), ('chat-b', 'u-1'), ('chat-a', 'gone');
            INSERT INTO work_units (task_id, id, source_message_id) VALUES
                ('chat-a', 'u1', 'u-1'), ('chat-c', 'u2', 'u-1'), ('chat-a', 'u3', 'u-2');
            INSERT INTO work_artifacts (id, chat_id, source_message_id) VALUES
                ('a1', 'chat-b', 'u-1'), ('a2', 'chat-a', 'u-2');
        `);
        const rt: MigrationRuntime = {
            db,
            hasTable: (name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined,
            transaction: (fn) => fn(),
            log: () => undefined,
        };
        expect(migration.done(rt)).toBe(false);
        migration.up(rt);
        expect(migration.done(rt)).toBe(true);

        expect(
            db.prepare('SELECT chat_id, message_id, entry_seq FROM chat_deliveries ORDER BY chat_id, message_id').all(),
        ).toEqual([
            { chat_id: 'chat-a', message_id: 'gone', entry_seq: null },
            { chat_id: 'chat-a', message_id: 'u-1', entry_seq: 1 },
            { chat_id: 'chat-b', message_id: 'u-1', entry_seq: 2 },
        ]);
        expect(db.prepare('SELECT id, source_entry_seq FROM work_units ORDER BY id').all()).toEqual([
            { id: 'u1', source_entry_seq: 1 },
            { id: 'u2', source_entry_seq: null }, // 跨房 u-1 不唯一 → 不猜
            { id: 'u3', source_entry_seq: 3 },
        ]);
        expect(db.prepare('SELECT id, source_entry_seq FROM work_artifacts ORDER BY id').all()).toEqual([
            { id: 'a1', source_entry_seq: 2 },
            { id: 'a2', source_entry_seq: 3 },
        ]);
        db.close();
    });
});
