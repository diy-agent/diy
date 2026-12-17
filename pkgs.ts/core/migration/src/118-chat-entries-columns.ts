import type { Migration } from './types.js';

/**
 * `chat_entries` 把「查询字段」从 item JSON 里提成列，`entity_id` 改名 `chat_id`。
 *
 * ## 为什么
 *
 * 时间线表原来只有 `(seq, entity_id, item, at)` 四列 —— 类型 / 作者 / 轮次 / 条目 id 全部
 * 埋在 `item` JSON 里，SQL 只能逐行 `json_extract`（7 条索引也全是表达式索引）；每条 SQL
 * 都得背 JSON 路径，而且无法直接用列做过滤 / 排序 / 统计。
 *
 * 2026-12-16（#16，storage-v2 第一刀）：把读路径真正当条件的字段提成普通列 ——
 * `item_id, type, scope, status, turn, turn_id, author_id, author_role`；
 * 其余内容（`data` / `target` / `origin` / `notify` …）仍留在 `item` JSON 里。
 * 同时 `entity_id` 改名 `chat_id`（表名/模块组已叫 chat，列继续叫 entity 是旧词）。
 *
 * ## 为什么不建 UNIQUE(item_id)
 *
 * 生产副本实测有 **80 个重复的 `$.id`**（94 组同房内重复）：`err-1` 之类 notice/error
 * 的 id 按序号复用，结论 `c-turn-…` 也有同一轮两条不同正文的情况（都是真行，不是重复
 * 拷贝）。硬加 UNIQUE 要么删历史数据、要么改 JSON 里的 id（会改坏引用语义）——都不做。
 * `item_id` 只是「提取列 + 普通索引」，查重语义由调用方自己守。
 *
 * ## 怎么做
 *
 * 1. `entity_id` → `chat_id`（SQLite RENAME COLUMN，索引定义会被自动改写）；
 * 2. ADD COLUMN 八列（可空，老/坏行留 NULL，不编值）；
 * 3. 从 JSON 回填（`json_valid` 守卫）；`scope` 存**生效值**（显式优先，
 *    否则按 `eventScopeOf()` 同一张表推导），runtime 写入口也一样写生效值；
 * 4. 7 条表达式索引改成列索引（仍保留 `fact_owner` / `interrupted` 两条表达式索引，
 *    因为它们的表达式引用 `data.botId` / `data.kind`，不在提列清单里）。
 */
export const migration: Migration = {
    id: 'chat-entries-columns',
    title: 'chat_entries 提列（item_id/type/scope/status/turn/turn_id/author_*）+ entity_id→chat_id',
    plan: {
        from: '`chat_entries(seq, entity_id, item, at)`；类型/作者/轮次/id 都在 item JSON 里',
        to: '`chat_entries(seq, chat_id, item_id, type, scope, status, turn, turn_id, author_id, author_role, at, item)` + 列索引',
        note: '只提列与改名；`item` JSON 原样保留。`item_id` 不建 UNIQUE（历史本身有 80 个重复 id）',
        rows: (rt): number => {
            if (!rt.hasTable('chat_entries')) return 0;
            return (rt.db.prepare('SELECT COUNT(*) AS n FROM chat_entries').get() as { n: number }).n;
        },
        detail: (rt): string => {
            if (!rt.hasTable('chat_entries')) return '没有 chat_entries';
            const cols = (rt.db.prepare('PRAGMA table_info(chat_entries)').all() as Array<{ name: string }>).map(
                (c) => c.name,
            );
            return cols.includes('item_id') ? '提列已完成' : `待提列（当前列：${cols.join(',')}）`;
        },
    },
    done: (rt): boolean => {
        if (!rt.hasTable('chat_entries')) return true;
        const cols = new Set(
            (rt.db.prepare('PRAGMA table_info(chat_entries)').all() as Array<{ name: string }>).map((c) => c.name),
        );
        return (
            cols.has('chat_id') &&
            cols.has('item_id') &&
            cols.has('type') &&
            cols.has('scope') &&
            cols.has('status') &&
            cols.has('turn') &&
            cols.has('turn_id') &&
            cols.has('author_id') &&
            cols.has('author_role')
        );
    },
    up: (rt): void => {
        if (!rt.hasTable('chat_entries')) return;
        const { db } = rt;
        const cols = (): Set<string> =>
            new Set(
                (db.prepare('PRAGMA table_info(chat_entries)').all() as Array<{ name: string }>).map((c) => c.name),
            );
        rt.transaction(() => {
            const have = cols();
            if (have.has('entity_id') && !have.has('chat_id')) {
                db.exec('ALTER TABLE chat_entries RENAME COLUMN entity_id TO chat_id');
            }
            const add = (name: string, type: string): void => {
                if (!have.has(name)) db.exec(`ALTER TABLE chat_entries ADD COLUMN ${name} ${type}`);
            };
            add('item_id', 'TEXT');
            add('type', 'TEXT');
            add('scope', 'TEXT');
            add('status', 'TEXT');
            add('turn', 'INTEGER');
            add('turn_id', 'TEXT');
            add('author_id', 'TEXT');
            add('author_role', 'TEXT');

            /*
             * 回填：scope 存生效值（显式优先、`room` 归一 `public`，缺省按 eventScopeOf 表推导）。
             * 只有合法 JSON 才回填（老表的表达式索引本来就要求 item 可解析；这里再守一道）。
             */
            db.exec(`
                UPDATE chat_entries SET
                    item_id = NULLIF(json_extract(item, '$.id'), ''),
                    type = json_extract(item, '$.type'),
                    scope = COALESCE(
                        CASE json_extract(item, '$.scope')
                            WHEN 'room' THEN 'public'
                            ELSE json_extract(item, '$.scope')
                        END,
                        CASE json_extract(item, '$.type')
                            WHEN 'chat' THEN 'public'
                            WHEN 'tool' THEN 'trace'
                            WHEN 'reasoning' THEN 'trace'
                            WHEN 'error' THEN 'ui'
                            WHEN 'notice' THEN CASE
                                WHEN json_extract(item, '$.data.kind') IN ('job-done', 'compact-request') THEN 'self'
                                ELSE 'ui'
                            END
                        END
                    ),
                    status = json_extract(item, '$.status'),
                    turn = json_extract(item, '$.turn'),
                    turn_id = json_extract(item, '$.turnId'),
                    author_id = json_extract(item, '$.author.id'),
                    author_role = json_extract(item, '$.author.role')
                WHERE json_valid(item)
            `);

            // 索引重建：旧的 7 条全是表达式索引（或引用 entity_id），统一换掉。
            const oldIndexes = [
                'chat_entries_chat_seq',
                'chat_entries_chat_at',
                'chat_entries_author_seq',
                'chat_entries_chat_role',
                'chat_entries_fact_owner_seq',
                'chat_entries_interrupted',
                'chat_entries_item_id',
            ];
            for (const name of oldIndexes) db.exec(`DROP INDEX IF EXISTS ${name}`);
            db.exec(`
                CREATE INDEX IF NOT EXISTS chat_entries_chat_seq ON chat_entries(chat_id, seq);
                CREATE INDEX IF NOT EXISTS chat_entries_chat_at ON chat_entries(chat_id, at);
                CREATE INDEX IF NOT EXISTS chat_entries_author_seq ON chat_entries(chat_id, author_id, seq)
                    WHERE author_id IS NOT NULL;
                CREATE INDEX IF NOT EXISTS chat_entries_chat_role ON chat_entries(chat_id, type, author_role, seq)
                    WHERE type = 'chat';
                CREATE INDEX IF NOT EXISTS chat_entries_fact_owner_seq ON chat_entries(
                    chat_id,
                    COALESCE(json_extract(item, '$.data.botId'), turn_id),
                    seq
                ) WHERE author_id IS NULL AND type IN ('notice', 'error');
                CREATE INDEX IF NOT EXISTS chat_entries_interrupted ON chat_entries(
                    chat_id,
                    turn_id,
                    json_extract(item, '$.data.botId')
                ) WHERE json_extract(item, '$.data.kind') = 'interrupted';
                CREATE INDEX IF NOT EXISTS chat_entries_item_id ON chat_entries(item_id)
                    WHERE item_id IS NOT NULL;
            `);
            const n = (db.prepare('SELECT COUNT(*) AS n FROM chat_entries').get() as { n: number }).n;
            rt.log(`chat-entries-columns：${String(n)} 行已回填列（item_id / type / scope / status / turn / turn_id / author_id / author_role）`);
        });
    },
};
