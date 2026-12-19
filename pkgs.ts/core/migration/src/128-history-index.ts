import type { Migration } from './types.js';

/**
 * 历史检索索引（RFC v2 / 批 8）：`search_text` 派生列 + FTS5 trigram + 关系表 + 索引状态表。
 *
 * ## 为什么
 *
 * RFC `docs/plans/2026-12-19-history-lookup-design.md`：
 *   · 搜索要在**抽取后的纯文本**上做，不再 LIKE `item` / `message` 原始 JSON（搜 `user` 会命中所有 role）；
 *   · 中文子串可搜（FTS5 trigram；<3 字回退 LIKE on `search_text`）；
 *   · 关系（`history.related`）用一张派生关系表 + 既有外键（可重建）；
 *   · 回填/索引进度要如实报 `coverage`（无结果 ≠ 不存在）。
 *
 * ## 做了什么
 *
 * 1. 三张表加 `search_text TEXT`（`chat_entries` / `agent_session_messages` / `work_journal`）；
 * 2. FTS5 trigram 虚表 + 触发器（INSERT/UPDATE/DELETE 同步；rowid = 源表 seq）；
 * 3. `history_relations(from_ref, relation, to_ref, created_at)` + 索引；
 * 4. `history_index_state(source, state, indexed_through, indexed_at, note)`（初始 pending，回填后置 indexed）；
 * 5. 补齐过滤索引（chat/type、chat/turn、bot/turn）；
 * 6. 能直接从现有外键种下的关系先种上（journal→requirement、requirement→artifact、requirement→batch）；
 * 7. 回填 `search_text` **不放在迁移里**：抽取逻辑真源在 entity-runtime 的 `history-text.ts`，
 *    由服务启动后台分批回填（见 `backfillHistorySearch`）—— 避免迁移包复制一份抽取器。
 *
 * 老行回填前 `search_text IS NULL`；搜索会从 `history_index_state` 如实报 `partial`（不假装完整）。
 */
export const migration: Migration = {
    id: 'history-index',
    title: '历史检索索引：search_text + FTS5(trigram) + history_relations + history_index_state',
    plan: {
        from: '历史检索只能 LIKE 原始 JSON（搜 user 命中全部 role）/ 无全文索引 / 无关系表',
        to: 'search_text 派生列 + 三张 FTS5 trigram 表（触发器同步）+ history_relations + history_index_state',
        note: '只加索引与派生列，不改原文；search_text 后台回填（见 backfillHistorySearch）',
        rows: (rt): number => {
            if (!rt.hasTable('chat_entries')) return 0;
            const a = rt.db.prepare('SELECT COUNT(*) AS n FROM chat_entries').get() as { n: number };
            const b = rt.hasTable('agent_session_messages')
                ? (rt.db.prepare('SELECT COUNT(*) AS n FROM agent_session_messages').get() as { n: number })
                : { n: 0 };
            return a.n + b.n;
        },
    },
    done: (rt): boolean =>
        rt.hasTable('history_relations') &&
        rt.hasTable('history_index_state') &&
        rt.hasTable('chat_entries_fts') &&
        rt.hasTable('chat_entries') &&
        rt.columns('chat_entries').has('search_text') &&
        rt.hasTable('agent_session_messages') &&
        rt.columns('agent_session_messages').has('search_text'),
    up: (rt): void => {
        const { db } = rt;
        rt.transaction(() => {
            const add = (table: string, col: string): void => {
                if (!rt.hasTable(table)) return;
                if (!rt.columns(table).has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} TEXT`);
            };
            add('chat_entries', 'search_text');
            add('agent_session_messages', 'search_text');
            add('work_journal', 'search_text');

            // —— FTS5：独立表（rowid = 源表 seq，全局自增主键）——
            db.exec(`
                CREATE VIRTUAL TABLE IF NOT EXISTS chat_entries_fts USING fts5(
                    text, chat_id UNINDEXED, turn UNINDEXED, type UNINDEXED,
                    tokenize = 'trigram'
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS agent_session_messages_fts USING fts5(
                    text, bot_id UNINDEXED, turn UNINDEXED, kind UNINDEXED,
                    tokenize = 'trigram'
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS work_journal_fts USING fts5(
                    text, chat_id UNINDEXED,
                    tokenize = 'trigram'
                );
            `);

            // —— 触发器：写入/回填/删行都同步 FTS（老数据回填 UPDATE search_text 会走 au 触发器）——
            db.exec(`
                CREATE TRIGGER IF NOT EXISTS chat_entries_fts_ai AFTER INSERT ON chat_entries BEGIN
                    INSERT INTO chat_entries_fts(rowid, text, chat_id, turn, type)
                    VALUES (new.seq, COALESCE(new.search_text, ''), new.chat_id, new.turn, new.type);
                END;
                CREATE TRIGGER IF NOT EXISTS chat_entries_fts_au AFTER UPDATE OF search_text ON chat_entries BEGIN
                    DELETE FROM chat_entries_fts WHERE rowid = old.seq;
                    INSERT INTO chat_entries_fts(rowid, text, chat_id, turn, type)
                    VALUES (new.seq, COALESCE(new.search_text, ''), new.chat_id, new.turn, new.type);
                END;
                CREATE TRIGGER IF NOT EXISTS chat_entries_fts_ad AFTER DELETE ON chat_entries BEGIN
                    DELETE FROM chat_entries_fts WHERE rowid = old.seq;
                END;
            `);
            if (rt.hasTable('agent_session_messages')) {
                db.exec(`
                    CREATE TRIGGER IF NOT EXISTS agent_session_messages_fts_ai AFTER INSERT ON agent_session_messages BEGIN
                        INSERT INTO agent_session_messages_fts(rowid, text, bot_id, turn, kind)
                        VALUES (new.seq, COALESCE(new.search_text, ''), new.bot_id, new.turn, new.kind);
                    END;
                    CREATE TRIGGER IF NOT EXISTS agent_session_messages_fts_au AFTER UPDATE OF search_text ON agent_session_messages BEGIN
                        DELETE FROM agent_session_messages_fts WHERE rowid = old.seq;
                        INSERT INTO agent_session_messages_fts(rowid, text, bot_id, turn, kind)
                        VALUES (new.seq, COALESCE(new.search_text, ''), new.bot_id, new.turn, new.kind);
                    END;
                    CREATE TRIGGER IF NOT EXISTS agent_session_messages_fts_ad AFTER DELETE ON agent_session_messages BEGIN
                        DELETE FROM agent_session_messages_fts WHERE rowid = old.seq;
                    END;
                `);
            }
            if (rt.hasTable('work_journal')) {
                db.exec(`
                    CREATE TRIGGER IF NOT EXISTS work_journal_fts_ai AFTER INSERT ON work_journal BEGIN
                        INSERT INTO work_journal_fts(rowid, text, chat_id)
                        VALUES (new.seq, COALESCE(new.search_text, new.text, ''), new.chat_id);
                    END;
                    CREATE TRIGGER IF NOT EXISTS work_journal_fts_au AFTER UPDATE OF search_text ON work_journal BEGIN
                        DELETE FROM work_journal_fts WHERE rowid = old.seq;
                        INSERT INTO work_journal_fts(rowid, text, chat_id)
                        VALUES (new.seq, COALESCE(new.search_text, new.text, ''), new.chat_id);
                    END;
                    CREATE TRIGGER IF NOT EXISTS work_journal_fts_ad AFTER DELETE ON work_journal BEGIN
                        DELETE FROM work_journal_fts WHERE rowid = old.seq;
                    END;
                `);
            }

            // —— 关系图 + 索引状态 ——
            db.exec(`
                CREATE TABLE IF NOT EXISTS history_relations (
                    from_ref   TEXT NOT NULL,
                    relation   TEXT NOT NULL,
                    to_ref     TEXT NOT NULL,
                    created_at INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (from_ref, relation, to_ref)
                );
                CREATE INDEX IF NOT EXISTS history_relations_from ON history_relations(from_ref);
                CREATE INDEX IF NOT EXISTS history_relations_to ON history_relations(to_ref);
                CREATE TABLE IF NOT EXISTS history_index_state (
                    source           TEXT PRIMARY KEY,
                    state            TEXT NOT NULL,
                    indexed_through  TEXT,
                    indexed_at       INTEGER,
                    note             TEXT
                );
            `);
            for (const source of ['chat', 'session', 'journal', 'work', 'artifact']) {
                db.prepare(
                    'INSERT INTO history_index_state (source, state, indexed_through, indexed_at, note) VALUES (?,?,?,?,?) ' +
                        'ON CONFLICT(source) DO NOTHING',
                ).run(source, source === 'work' || source === 'artifact' ? 'indexed' : 'pending', null, null, null);
            }

            // —— 过滤索引 ——
            if (rt.hasTable('chat_entries')) {
                db.exec(`
                    CREATE INDEX IF NOT EXISTS chat_entries_chat_type_seq ON chat_entries(chat_id, type, seq);
                    CREATE INDEX IF NOT EXISTS chat_entries_chat_turn_seq ON chat_entries(chat_id, turn, seq);
                `);
            }
            if (rt.hasTable('agent_session_messages')) {
                db.exec(`CREATE INDEX IF NOT EXISTS agent_session_messages_bot_turn ON agent_session_messages(bot_id, turn, seq);`);
            }

            // —— 从现有外键种子关系（可重跑：PK 去重）——
            if (rt.hasTable('work_journal') && rt.hasTable('work_requirements')) {
                db.exec(`
                    INSERT OR IGNORE INTO history_relations (from_ref, relation, to_ref, created_at)
                    SELECT 'history://decision/journal/' || chat_id || '/' || seq,
                           'belongs_to',
                           'history://work/requirement/' || chat_id || '/' || requirement,
                           at
                    FROM work_journal
                    WHERE requirement IS NOT NULL AND requirement <> ''
                `);
            }
            if (rt.hasTable('work_artifacts') && rt.hasTable('work_requirements')) {
                db.exec(`
                    INSERT OR IGNORE INTO history_relations (from_ref, relation, to_ref, created_at)
                    SELECT 'history://work/requirement/' || chat_id || '/' || requirement_id,
                           'produced',
                           'history://artifact/artifact/' || id,
                           created_at
                    FROM work_artifacts
                    WHERE requirement_id IS NOT NULL AND requirement_id <> ''
                `);
            }
            if (rt.hasTable('work_batches')) {
                try {
                    db.exec(`
                        INSERT OR IGNORE INTO history_relations (from_ref, relation, to_ref, created_at)
                        SELECT 'history://work/requirement/' || b.task_id || '/' || je.value,
                               'implemented_by',
                               'history://work/batch/' || b.task_id || '/' || b.id,
                               b.created_at
                        FROM work_batches AS b, json_each(b.requirements) AS je
                        WHERE json_valid(b.requirements) AND json_type(b.requirements) = 'array'
                    `);
                } catch {
                    /* 老库里 requirements 可能是坏 JSON：关系种不上不影响别的 */
                }
            }
            rt.log('history-index：search_text 列 + FTS5(trigram) + relations/index_state 已建（search_text 待后台回填）');
        });
    },
};
