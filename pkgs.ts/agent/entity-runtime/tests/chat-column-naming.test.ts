// chat-column-naming.test.ts —— 122：六张表的归属列统一叫 chat_id。
import { describe, expect, it } from 'vitest';
import { openTestStore } from './test-store';

describe('chat 列命名统一（迁移 122）', () => {
    it('六张表：entity_id / work_journal.bot_id 已改 chat_id，索引定义跟着列走', () => {
        const store = openTestStore(':memory:');
        try {
            for (const table of ['chat_asks', 'chat_deliveries', 'chat_read', 'agent_turns', 'work_artifacts', 'work_journal']) {
                const cols = (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
                expect(cols, table).toContain('chat_id');
                expect(cols, table).not.toContain('entity_id');
            }
            const journalCols = (store.db.prepare('PRAGMA table_info(work_journal)').all() as Array<{ name: string }>).map((c) => c.name);
            expect(journalCols).not.toContain('bot_id');
            // 列改名后 SQLite 会自动改写索引 SQL（索引名保留，不带旧列）
            const openOne = store.db
                .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='agent_turns_open_one'")
                .get() as { sql: string };
            expect(openOne.sql).toContain('chat_id');
            expect(openOne.sql).not.toContain('entity_id');
            // chat_asks_entity 是 116 留下的索引名（含 entity_id 字样），但定义已指向 chat_id
            const asksIdx = store.db
                .prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='chat_asks_entity'")
                .get() as { sql: string };
            expect(asksIdx.sql).toContain('chat_id');
        } finally {
            store.db.close();
        }
    });
});
