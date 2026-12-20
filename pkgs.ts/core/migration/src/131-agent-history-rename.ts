import type { Migration } from './types.js';

/**
 * 历史检索两张表按包组前缀改名（2026-12-20，批 15 / u42）：
 *
 *   · `history_relations` → `agent_history_relations`
 *   · `history_index_state` → `agent_history_index_state`
 *
 * 命名约定 `<pkggroup>_<name>`（迁移 116）：历史检索归 entity-runtime（运行时组，
 * 和 `agent_turns` / `agent_session_messages` 同组）→ `agent_`；128 临时用的 `history_`
 * 不是包组前缀。索引名跟着改（SQLite 没有 RENAME INDEX：DROP 再按新名重建）。
 *
 * 128 / 130 的迁移文件不动（历史迁移只追加）；新库重放 128 仍建旧名，跑到本条改名。
 */
const TABLE_RENAMES: ReadonlyArray<[string, string]> = [
    ['history_relations', 'agent_history_relations'],
    ['history_index_state', 'agent_history_index_state'],
];

const INDEX_RENAMES: ReadonlyArray<[string, string]> = [
    ['history_relations_from', 'agent_history_relations_from'],
    ['history_relations_to', 'agent_history_relations_to'],
];

export const migration: Migration = {
    id: 'agent-history-rename',
    title: '历史检索表改名：history_relations / history_index_state → agent_history_*',
    plan: {
        from: 'history_relations / history_index_state（索引 history_relations_from / history_relations_to）',
        to: 'agent_history_relations / agent_history_index_state（索引 agent_history_relations_from / agent_history_relations_to）',
        note: '只改名与索引重建；128 的建表不改（历史迁移只追加）；幂等',
        rows: (rt): number => {
            let total = 0;
            for (const [from] of TABLE_RENAMES) {
                if (!rt.hasTable(from)) continue;
                total += (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get() as { n: number }).n;
            }
            return total;
        },
        detail: (rt): string => {
            const pending = TABLE_RENAMES.filter(([from]) => rt.hasTable(from));
            return pending.length === 0 ? '已经全是新名字（无需改名）' : `${String(pending.length)} 张表要改名`;
        },
    },
    done: (rt): boolean => TABLE_RENAMES.every(([from]) => !rt.hasTable(from)),
    up: (rt): void => {
        const { db } = rt;
        rt.transaction(() => {
            const renamed: string[] = [];
            for (const [from, to] of TABLE_RENAMES) {
                if (!rt.hasTable(from) || rt.hasTable(to)) continue;
                db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
                renamed.push(`${from}→${to}`);
            }
            if (renamed.length === 0) return;
            for (const [from, to] of INDEX_RENAMES) {
                const row = db
                    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
                    .get(from) as { sql?: string } | undefined;
                if (row?.sql === undefined) continue;
                db.exec(`DROP INDEX "${from}"`);
                const pattern = new RegExp(
                    `^(CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)${from}(?=\\s|$)`,
                );
                db.exec(row.sql.replace(pattern, `$1${to}`));
            }
            rt.log(`agent-history-rename：改 ${String(renamed.length)} 张表（${renamed.join(', ')}）`);
        });
    },
};
