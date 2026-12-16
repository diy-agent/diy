import type { Migration } from './types.js';

/**
 * 表名按模块组前缀改名（2026-12-16，用户定：「表名用 pkggroup + name 隔离」）。
 *
 * ## 为什么
 *
 * 18 张表名是历年攒下来的（`entity_items` / `bot_messages` / `task_units` / `schema_migrations` …），
 * 没有归属信息：一个表属于哪个包组、跟谁一起拆/迁，只能去读 SQL。统一成
 * **`<pkggroup>_<name>`** 之后，前缀就是归属，跨组 join 一眼可见。
 *
 * 模块组（不是 pkgs.ts 一级目录 —— 那会把 17/18 张都叫 `agent_*`，没有区分度）：
 *
 *   · `work_`  —— 任务 / 项目 / 需求账本 / 产物（`@diy-agent/work`）
 *   · `chat_`  —— 对话可见层（时间线 / 投递 / 已读 / 草稿 / 提问）
 *   · `agent_` —— 运行时：Bot 身份 / 轮次 / 会话上下文
 *   · 迁移记账表 `schema_migrations` → `migration_history`（迁移模块组）也在这条里改名；
 *     但迁移器对它**按需取名**（`run.ts` 的 table()：116 之前叫 schema_migrations，之后叫
 *     migration_history）—— 历史迁移 114 还会直接 UPDATE schema_migrations。
 *
 * ## 怎么做
 *
 * 只改**名字**，不改列、不改数据、不改外键语义：
 *   1. `ALTER TABLE 旧 RENAME TO 新`（SQLite 会自动改写外键 / 索引 SQL 里的表名）；
 *   2. 索引**名字**不会跟着改 —— 逐个 DROP 再按新名字重建（SQLite 没有 RENAME INDEX）。
 *
 * ⚠️ 历史迁移文件一个都不改：它们跑在 116 之前，SQL 里必须继续写旧表名；
 * `db.ts` 的 `createSchema()` 也保留旧名建表（新库先建旧表名 → 跑到 116 → 变新名）。
 */
export const migration: Migration = {
    id: 'table-prefix',
    title: '表名按模块组前缀改名（work_ / chat_ / agent_）',
    plan: {
        from: '`tasks` `projects` `task_units` `task_batches` `artifacts` `counters` `entity_links` `journal` `entity_items` `deliveries` `entity_read` `drafts` `asks` `bots` `turns` `bot_messages` `bot_session_state` `schema_migrations`',
        to: '`work_tasks` `work_projects` `work_units` `work_batches` `work_artifacts` `work_counters` `work_links` `work_journal` `chat_entries` `chat_deliveries` `chat_read` `chat_drafts` `chat_asks` `agent_bots` `agent_turns` `agent_session_messages` `agent_session_state` `migration_history`',
        note: '只改表名与索引名（索引 DROP + 按新名重建）；列 / 数据 / 约束不变；历史迁移不动',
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
            return pending.length === 0 ? '已经全部是新名字（无需改名）' : `${String(pending.length)} 张表要改名`;
        },
    },
    done: (rt): boolean => TABLE_RENAMES.every(([from]) => !rt.hasTable(from)),
    up: (rt): void => {
        const { db } = rt;
        const renamed: string[] = [];
        rt.transaction(() => {
            for (const [from, to] of TABLE_RENAMES) {
                if (!rt.hasTable(from)) continue;
                if (rt.hasTable(to)) continue;
                db.exec(`ALTER TABLE ${from} RENAME TO ${to}`);
                renamed.push(`${from}→${to}`);
            }
            if (renamed.length === 0) return;
            /*
             * 索引名不跟表改名走：把 `sqlite_master` 里的 sql 读出来（此时已指向新表名），
             * DROP 掉旧名的索引，再按新名字重建。
             */
            for (const [from, to] of INDEX_RENAMES) {
                const row = db
                    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
                    .get(from) as { sql?: string } | undefined;
                if (row?.sql === undefined) continue;
                db.exec(`DROP INDEX "${from}"`);
                const pattern = new RegExp(`^(CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)${from}(?=\\s|$)`);
                db.exec(row.sql.replace(pattern, `$1${to}`));
            }
            rt.log(`table-prefix：改 ${String(renamed.length)} 张表（${renamed.join(', ')}）`);
        });
    },
};

/** 旧表名 → 新表名（顺序 = 依赖方向：tasks 指 projects，改名先后不影响；SQLite 会自动改外键里的引用） */
const TABLE_RENAMES: ReadonlyArray<readonly [string, string]> = [
    ['tasks', 'work_tasks'],
    ['projects', 'work_projects'],
    ['task_units', 'work_units'],
    ['task_batches', 'work_batches'],
    ['artifacts', 'work_artifacts'],
    ['counters', 'work_counters'],
    ['entity_links', 'work_links'],
    ['journal', 'work_journal'],
    ['entity_items', 'chat_entries'],
    ['deliveries', 'chat_deliveries'],
    ['entity_read', 'chat_read'],
    ['drafts', 'chat_drafts'],
    ['asks', 'chat_asks'],
    ['bots', 'agent_bots'],
    ['turns', 'agent_turns'],
    ['bot_messages', 'agent_session_messages'],
    ['bot_session_state', 'agent_session_state'],
    ['schema_migrations', 'migration_history'],
];

/** 索引旧名 → 新名（只列具名索引；`sqlite_autoindex_*` 是约束自动建的，不用动） */
const INDEX_RENAMES: ReadonlyArray<readonly [string, string]> = [
    ['artifacts_unit', 'work_artifacts_unit'],
    ['asks_entity', 'chat_asks_entity'],
    ['bot_messages_bot', 'agent_session_messages_bot'],
    ['bot_messages_source', 'agent_session_messages_source'],
    ['bots_domain', 'agent_bots_domain'],
    ['items_author_seq', 'chat_entries_author_seq'],
    ['items_chat_role', 'chat_entries_chat_role'],
    ['items_entity', 'chat_entries_chat_seq'],
    ['items_entity_at', 'chat_entries_chat_at'],
    ['items_fact_owner_seq', 'chat_entries_fact_owner_seq'],
    ['items_interrupted', 'chat_entries_interrupted'],
    ['items_item_id', 'chat_entries_item_id'],
    ['entity_links_to', 'work_links_to'],
    ['journal_bot_id', 'work_journal_bot_id'],
    ['task_batches_one_active', 'work_batches_one_active'],
    ['task_batches_task', 'work_batches_task'],
    ['task_units_number', 'work_units_number'],
    ['task_units_task', 'work_units_task'],
    ['tasks_project', 'work_tasks_project'],
    ['turns_entity', 'agent_turns_entity'],
    ['turns_open_one', 'agent_turns_open_one'],
];
