import type { Migration, MigrationRuntime } from './types.js';

/**
 * 历史检索 FTS5 表改 **contentless**（2026-12-24，任务 #191）。
 *
 * 为什么：12-20 的 `history-index`（128）建的是普通 FTS5 表，`content` 里又存了一份
 * `search_text` 的副本 —— 真机 3GB 库里三张 FTS 的 `*_content` 表合计 ~462MB
 * （chat 206MB + agent_session_messages 256MB + work_journal 少量）。
 * 查询只用 `rowid` + `MATCH`（见 entity-runtime/history.ts::qCond），从不读 FTS 的列；
 * 正文真源在源表 `search_text`，所以把 `content` 去掉、保留 trigram 索引。
 *
 * 为什么带 `contentless_delete=1`：FTS5 默认的 contentless 表不支持 `DELETE`，而
 * 触发器（AI/AU/AD）要按 rowid 删旧行；`contentless_delete=1`（SQLite 3.43+，本机 3.53）
 * 让 `DELETE FROM fts WHERE rowid = ?` 正常，AI/AU/AD 触发器不用改语义。
 *
 * 重建方式：先拆掉 128 的三组触发器 → 按 `content=''` 重建三张虚表并从源表回填 →
 * 按 128 原样重建触发器。整步在迁移事务里（失败整体回滚）。不改源表与 search_text。
 */

interface FtsRebuildSpec {
    readonly fts: string;
    readonly source: string;
    readonly columns: string;
    readonly textExpr: string;
    readonly triggers: readonly string[];
    readonly triggerSql: string;
}

function triggerNamesOf(base: string): readonly string[] {
    return [`${base}_ai`, `${base}_au`, `${base}_ad`];
}

const SPECS: readonly FtsRebuildSpec[] = [
    {
        fts: 'chat_entries_fts',
        source: 'chat_entries',
        columns: 'text, chat_id UNINDEXED, turn UNINDEXED, type UNINDEXED, tokenize = \'trigram\'',
        textExpr: "COALESCE(search_text, '')",
        triggers: triggerNamesOf('chat_entries_fts'),
        triggerSql: `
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
        `,
    },
    {
        fts: 'agent_session_messages_fts',
        source: 'agent_session_messages',
        columns: 'text, bot_id UNINDEXED, turn UNINDEXED, kind UNINDEXED, tokenize = \'trigram\'',
        textExpr: "COALESCE(search_text, '')",
        triggers: triggerNamesOf('agent_session_messages_fts'),
        triggerSql: `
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
        `,
    },
    {
        fts: 'work_journal_fts',
        source: 'work_journal',
        columns: "text, chat_id UNINDEXED, tokenize = 'trigram'",
        textExpr: "COALESCE(search_text, text, '')",
        triggers: triggerNamesOf('work_journal_fts'),
        triggerSql: `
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
        `,
    },
];

function ftsSqlOf(rt: MigrationRuntime, table: string): string | undefined {
    if (!rt.hasTable(table)) return undefined;
    const row = rt.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
        | { sql?: string }
        | undefined;
    return typeof row?.sql === 'string' ? row.sql : undefined;
}

/** `content=''`（contentless）判据；SQLite 会把 DDL 规整成这个写法 */
function isContentless(sql: string | undefined): boolean {
    return sql !== undefined && /content\s*=\s*''/.test(sql);
}

export const migration: Migration = {
    id: 'fts-contentless',
    title: '历史检索 FTS5 表改 contentless（去掉重复 content，省 ~460MB）',
    plan: {
        from: '三张 FTS5(trigram) 表带 content 表（正文再存一份，与源表 search_text 重复）',
        to: "FTS5(content='', contentless_delete=1)：只留 trigram 索引，rowid = 源表 seq",
        note: '不改源表与 search_text；触发器按原样重建；重建在迁移事务里',
        rows: (rt) => {
            let total = 0;
            for (const spec of SPECS) {
                if (!rt.hasTable(spec.source)) continue;
                if (isContentless(ftsSqlOf(rt, spec.fts))) continue;
                const row = rt.db.prepare(`SELECT COUNT(*) AS n FROM ${spec.source}`).get() as { n: number };
                total += row.n;
            }
            return total;
        },
    },
    done: (rt) => {
        for (const spec of SPECS) {
            if (!rt.hasTable(spec.source)) continue;
            if (!isContentless(ftsSqlOf(rt, spec.fts))) return false;
        }
        return true;
    },
    up: (rt) => {
        rt.transaction(() => {
            for (const spec of SPECS) {
                if (!rt.hasTable(spec.source) || !rt.hasTable(spec.fts)) continue;
                if (isContentless(ftsSqlOf(rt, spec.fts))) continue;
                for (const trigger of spec.triggers) rt.db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
                rt.db.exec(`DROP TABLE ${spec.fts}`);
                rt.db.exec(
                    `CREATE VIRTUAL TABLE ${spec.fts} USING fts5(${spec.columns}, content='', contentless_delete=1)`,
                );
                rt.db.exec(
                    `INSERT INTO ${spec.fts}(rowid, text) SELECT seq, ${spec.textExpr} FROM ${spec.source}`,
                );
                rt.db.exec(spec.triggerSql);
            }
            rt.log('fts-contentless：三张 FTS5 表已改 contentless（content 表已去掉，正文仍在源表 search_text）');
        });
    },
};
