import type { Migration } from './types.js';

/**
 * 来源引用加可靠记录身份 `entry_seq`（2026-12-17，#20 / storage-v2 review 后续）。
 *
 * `item.id` 在历史上有重复（`err-1` / `c-turn-…`），不能当精确行引用。但「这条消息」
 * 在 `chat_entries` 里有真正的行身份 `seq`（自增主键、全局唯一）。这里给三处来源引用
 * 补 `entry_seq`（可空，历史无法唯一对应的留 NULL），旧 `message_id` 列原样保留兼容：
 *   · `chat_deliveries.entry_seq` ← 该投递对应的消息行
 *   · `work_units.source_entry_seq` ← 需求来源消息行
 *   · `work_artifacts.source_entry_seq` ← 产物来源消息行
 *
 * 回填优先同 chat（`chat_id` / `task_id`）匹配，其次全局唯一 id 匹配；不唯一的留 NULL
 *（不猜）。
 */
const TARGETS: ReadonlyArray<readonly [table: string, column: string]> = [
    ['chat_deliveries', 'entry_seq'],
    ['work_units', 'source_entry_seq'],
    ['work_artifacts', 'source_entry_seq'],
];

export const migration: Migration = {
    id: 'entry-seq-refs',
    title: '来源引用加可靠记录身份 entry_seq（deliveries / units / artifacts）',
    plan: {
        from: 'chat_deliveries / work_units / work_artifacts 的来源只记 item id（历史有重复）',
        to: '加 `entry_seq` / `source_entry_seq` 指向 `chat_entries.seq`（可空；同房优先回填，唯一才填）',
        note: '旧 message_id 列保留兼容；不回写历史 JSON',
        rows: (rt): number => {
            let total = 0;
            for (const [table] of TARGETS) {
                if (!rt.hasTable(table)) continue;
                total += (rt.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
            }
            return total;
        },
    },
    done: (rt): boolean =>
        TARGETS.every(([table, column]) => {
            if (!rt.hasTable(table)) return true;
            return (rt.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(
                (row) => row.name === column,
            );
        }),
    up: (rt): void => {
        if (!rt.hasTable('chat_entries')) return;
        rt.transaction(() => {
            const addColumn = (table: string, column: string): void => {
                if (!rt.hasTable(table)) return;
                const cols = (rt.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
                    (row) => row.name,
                );
                if (!cols.includes(column)) rt.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER`);
            };
            for (const [table, column] of TARGETS) addColumn(table, column);

            const backfill = (table: string, chatCol: string, itemCol: string, seqCol: string): void => {
                if (!rt.hasTable(table)) return;
                // 1) 同一个 chat 里按 item id 找（重复时取最新那条 —— 新写的消息 id 通常就在末尾）
                rt.db.exec(`
                    UPDATE ${table}
                       SET ${seqCol} = (
                           SELECT c.seq FROM chat_entries c
                            WHERE c.chat_id = ${table}.${chatCol}
                              AND c.item_id = ${table}.${itemCol}
                            ORDER BY c.seq DESC LIMIT 1
                       )
                     WHERE ${seqCol} IS NULL AND ${itemCol} <> ''
                       AND EXISTS (SELECT 1 FROM chat_entries c
                                    WHERE c.chat_id = ${table}.${chatCol}
                                      AND c.item_id = ${table}.${itemCol})
                `);
                // 2) 跨 chat 来源：只有全局唯一匹配才回填（不唯一留 NULL，不猜）
                rt.db.exec(`
                    UPDATE ${table}
                       SET ${seqCol} = (
                           SELECT c.seq FROM chat_entries c
                            WHERE c.item_id = ${table}.${itemCol}
                            ORDER BY c.seq LIMIT 1
                       )
                     WHERE ${seqCol} IS NULL AND ${itemCol} <> ''
                       AND (SELECT COUNT(*) FROM chat_entries c WHERE c.item_id = ${table}.${itemCol}) = 1
                `);
            };
            backfill('chat_deliveries', 'chat_id', 'message_id', 'entry_seq');
            backfill('work_units', 'task_id', 'source_message_id', 'source_entry_seq');
            backfill('work_artifacts', 'chat_id', 'source_message_id', 'source_entry_seq');
            rt.log('entry-seq-refs：三张来源引用表已补 entry_seq 并回填（同房优先 / 唯一才填）');
        });
    },
};
