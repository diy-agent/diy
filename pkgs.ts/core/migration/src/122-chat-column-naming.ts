import type { Migration } from './types.js';

/**
 * chat / 执行层表的归属列传一律改名 `chat_id`（2026-12-17，#19，storage-v2 review 后续）。
 *
 * 同一个「对话/领域 id」在库里曾有三种列名：`entity_id`（chat_* / agent_turns /
 * work_artifacts）、`work_journal.bot_id`（其实是房间/领域 id，不是 bot 的 UUID）、
 * 以及已经叫对的 `chat_id`（chat_entries 118 改、agent_turn_requests 117 建）。
 * 语义都是「这条记录属于哪个对话」，统一成 `chat_id` 之后 SQL 不再每个表记一套别名。
 *
 * 只改列名（`ALTER TABLE ... RENAME COLUMN`，SQLite 会自动改写索引 / 唯一约束 / 主键定义）；
 * 索引**名字**暂不跟着改（避免一次迁移动太多名字；现有索引名还可能被计划/测试引用）。
 * 历史迁移文件与 `createSchema()` 一律不动 —— 它们跑在 122 之前，仍用旧列名。
 */
const RENAMES: ReadonlyArray<readonly [table: string, from: string, to: string]> = [
    ['chat_asks', 'entity_id', 'chat_id'],
    ['chat_deliveries', 'entity_id', 'chat_id'],
    ['chat_read', 'entity_id', 'chat_id'],
    ['agent_turns', 'entity_id', 'chat_id'],
    ['work_artifacts', 'entity_id', 'chat_id'],
    ['work_journal', 'bot_id', 'chat_id'],
];

export const migration: Migration = {
    id: 'chat-column-naming',
    title: '归属列传统一改 chat_id（entity_id / work_journal.bot_id → chat_id）',
    plan: {
        from: 'chat_asks / chat_deliveries / chat_read / agent_turns / work_artifacts 的 `entity_id` + `work_journal.bot_id`',
        to: '六张表的归属列传统一叫 `chat_id`（列改名；索引定义随列自动更新）',
        note: '只改列名；历史迁移与 createSchema 保持旧名',
        rows: (rt): number => {
            let total = 0;
            for (const [table] of RENAMES) {
                if (!rt.hasTable(table)) continue;
                total += (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
            }
            return total;
        },
    },
    done: (rt): boolean =>
        RENAMES.every(([table, from, to]) => {
            if (!rt.hasTable(table)) return true;
            const cols = new Set(
                (rt.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
            );
            return cols.has(to) && !cols.has(from);
        }),
    up: (rt): void => {
        rt.transaction(() => {
            const renamed: string[] = [];
            for (const [table, from, to] of RENAMES) {
                if (!rt.hasTable(table)) continue;
                const cols = new Set(
                    (rt.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
                        (row) => row.name,
                    ),
                );
                if (!cols.has(from) || cols.has(to)) continue;
                rt.db.exec(`ALTER TABLE ${table} RENAME COLUMN ${from} TO ${to}`);
                renamed.push(`${table}.${from}→${to}`);
            }
            if (renamed.length > 0) rt.log(`chat-column-naming：改 ${String(renamed.length)} 列（${renamed.join(', ')}）`);
        });
    },
};
