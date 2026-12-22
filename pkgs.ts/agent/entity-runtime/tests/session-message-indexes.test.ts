// session-message-indexes.test.ts —— 迁移 136：会话消息表的补充索引（2026-12-21 事故）。
//
// 事故里 `api.db.query` 在主线程对 `search_text LIKE '%…%'` 全表扫；全文该走 128 的
// FTS5 trigram。这条迁移补的是非文本过滤的索引（`at` 时间窗 + `retired_at` 退休历史扫描）。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { openStore } from '../src/db';

let dir = '';
afterEach(() => {
    if (dir !== '') rmSync(dir, { recursive: true, force: true });
    dir = '';
});

function planOf(store: ReturnType<typeof openStore>, sql: string): string {
    return (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail?: string }>)
        .map((row) => String(row.detail ?? ''))
        .join(' | ');
}

describe('迁移 136：agent_session_messages 补充索引', () => {
    it('新库建出 at 索引与 retired_at 部分索引', async () => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-session-indexes-'));
        const store = openStore(join(dir, 'diy2.db'));
        const names = (
            store.db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_session_messages'")
                .all() as Array<{ name: string }>
        ).map((row) => row.name);
        expect(names).toContain('agent_session_messages_at');
        expect(names).toContain('agent_session_messages_retired_seq');
        store.db.close();
    });

    it('时间窗过滤与退休历史扫描走新索引（EXPLAIN QUERY PLAN 不含全表 SCAN）', async () => {
        dir = mkdtempSync(join(tmpdir(), 'diy2-session-indexes-plan-'));
        const store = openStore(join(dir, 'diy2.db'));
        const byAt = planOf(store, 'SELECT seq FROM agent_session_messages WHERE at >= 1 ORDER BY at LIMIT 10');
        expect(byAt).toContain('agent_session_messages_at');
        const retired = planOf(
            store,
            "SELECT seq, message FROM agent_session_messages WHERE retired_at IS NOT NULL AND message LIKE '%reasoning%' AND seq > 0 ORDER BY seq LIMIT 10",
        );
        expect(retired).toContain('agent_session_messages_retired_seq');
        store.db.close();
    });
});
