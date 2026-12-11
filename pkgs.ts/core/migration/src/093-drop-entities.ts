import type { Migration, MigrationRuntime } from './types.js';

/**
 * 删掉身份表 `entities`：**存在性由域表自己回答**（2026-12-11，u249）。
 *
 * ## 为什么
 *
 * `entities(id, type, created_at)` 当年是「实体身份」的唯一登记处，tasks / projects / bots /
 * events / entity_links 都外键指着它。可它记的那点东西今天全是重复：
 *
 *   · `rooms.list` 早就不读它了 —— 房间从 `projects` / `tasks` / `flow_runs` 拼（`listRooms()`）；
 *   · `type` 与 `bots.type` 在生产里**逐行相同**（不一致 0 条）；
 *   · 真正在用它回答「这 id 存在吗」的只有三处：房间全集（`roomIdsOf`）、一处类型标签
 *     （`store.entityOf`）、`link()` 建边前的存在性校验。
 *
 * 而它挡路的方式很具体：一房一 bot 之后，**工作流房用的是 owner 的 bot**，于是 14 个工作流房
 * 有身份行、却没有对应 bot（那 14 行被 5430 条 `entity_items` 引用）。想把身份并进 `bots`，
 * 就得往 bots 里塞 14 行「没有 bot 的身份行」—— 换个名字把 entities 重造一遍。
 *
 * 用户 2026-12-11 裁：**删掉身份表**，存在性由域表回答（`tasks` / `projects` / `flow_runs` /
 * `bots` 各自回答「我是谁、我是什么类型」）。
 *
 * ## 怎么搬
 *
 * 5 张表外键指着 `entities`，SQLite 只能靠重建表去掉外键。**顺序是这次搬家的全部难点**：
 *
 *   · 直接 `DROP TABLE entities` 会按 `ON DELETE CASCADE` 把 children 一起清掉
 *     （079 那次把 tasks 整表清空的教训：事务内 `PRAGMA foreign_keys=OFF` 是空操作）；
 *   · 所以先逐张重建 children（此时它们不再指 entities），最后才 drop entities；
 *   · 但 `tasks.project_id` 又指着 `projects`，而重建 `projects` 要 drop 旧表 —— 那会级联
 *     清掉 tasks。于是 tasks 重建**两次**：先摘掉全部外键 → 重建 projects → tasks 再补回
 *     `project_id → projects(id)`。
 *
 * 事件存档（`events`）的两条外键一并不再要：`subject` 曾经靠 entities 级联删，
 * 现在由 `removeRoom` 显式删（同一行为的显式写法）；`actor` 曾经 `ON DELETE SET NULL`，
 * 同样在 `removeRoom` 里显式置空。
 */
export const migration: Migration = {
    id: 'drop-entities',
    title: '删掉身份表 entities（存在性由域表回答）',
    plan: {
        from: '`entities(id, type, created_at)` + 5 张表外键指着它；工作流房有身份行却没有 bot',
        to: '没有身份表：`tasks` / `projects` / `flow_runs` / `bots` 自己回答存在性与类型',
        note: '5 张表重建去掉外键；tasks 重建两次（先摘 `project_id` 再补回），最后 drop entities',
        detail: (rt): string => {
            if (!rt.hasTable('entities')) return '没有 entities 表';
            const row = rt.db.prepare('SELECT COUNT(*) AS n FROM entities').get() as { n: number };
            return `${String(row.n)} 行身份要退场（其中工作流房没有 bot 行）`;
        },
    },
    done: (rt): boolean => !rt.hasTable('entities'),
    up: (rt): void => {
        if (!rt.hasTable('entities')) return;
        rebuildWithoutEntities(rt);
        rt.db.exec('DROP TABLE entities');
        // 旧索引跟着表走（`DROP TABLE` 会一起删索引），不用单独清理
        rt.log('身份表已删：存在性由 tasks / projects / flow_runs / bots 回答');
    },
};

/**
 * 重建一张表：建新表 → 按 rowid/主键顺序搬行 → 删旧表 → 改名 → 重建索引。
 *
 * 为什么保留原顺序：`listRooms()` 里 `ORDER BY created_at ASC, rowid ASC` 是「同一时刻建的
 * 谁先谁后」的依据，重建后 rowid 变了就会悄悄换顺序。
 */
function rebuild(
    rt: MigrationRuntime,
    table: string,
    ddl: string,
    columns: readonly string[],
    orderBy: string,
    indexes: readonly string[],
): void {
    const { db } = rt;
    const list = columns.join(', ');
    db.exec(ddl);
    db.exec(`INSERT INTO ${table}_new (${list}) SELECT ${list} FROM ${table} ORDER BY ${orderBy}`);
    db.exec(`DROP TABLE ${table}`);
    db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
    for (const sql of indexes) db.exec(sql);
}

function rebuildWithoutEntities(rt: MigrationRuntime): void {
    const tasksColumns = [
        'id',
        'number',
        'title',
        'summary',
        'body',
        'project_id',
        'workspace',
        'status',
        'closed_at',
        'pinned_at',
        'focus_unit',
        'created_at',
        'updated_at',
    ];

    // ① tasks 先摘掉**全部**外键（含 project_id）—— 否则下一步重建 projects 会把 tasks 级联清空
    rebuild(
        rt,
        'tasks',
        `CREATE TABLE tasks_new (
            id TEXT PRIMARY KEY,
            number INTEGER NOT NULL UNIQUE,
            title TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            body TEXT NOT NULL DEFAULT '',
            project_id TEXT NOT NULL,
            workspace TEXT,
            status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
            closed_at INTEGER,
            pinned_at INTEGER,
            focus_unit TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL DEFAULT 0
        )`,
        tasksColumns,
        'rowid',
        [],
    );

    // ② projects：同样只剩自己的列
    rebuild(
        rt,
        'projects',
        `CREATE TABLE projects_new (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            workspace TEXT,
            created_at INTEGER NOT NULL
        )`,
        ['id', 'name', 'workspace', 'created_at'],
        'rowid',
        [],
    );

    // ③ tasks 把 `project_id → projects(id)` 补回去（任务必须有归属，这条约束要留着）
    rebuild(
        rt,
        'tasks',
        `CREATE TABLE tasks_new (
            id TEXT PRIMARY KEY,
            number INTEGER NOT NULL UNIQUE,
            title TEXT NOT NULL,
            summary TEXT NOT NULL DEFAULT '',
            body TEXT NOT NULL DEFAULT '',
            project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
            workspace TEXT,
            status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
            closed_at INTEGER,
            pinned_at INTEGER,
            focus_unit TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL DEFAULT 0
        )`,
        tasksColumns,
        'rowid',
        ['CREATE INDEX IF NOT EXISTS tasks_project ON tasks(project_id, status, id)'],
    );

    // ④ bots
    rebuild(
        rt,
        'bots',
        `CREATE TABLE bots_new (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            model_key TEXT,
            deleted_at INTEGER,
            color TEXT,
            instructions TEXT,
            reasoning_effort TEXT,
            state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active','paused','stopped'))
        )`,
        ['id', 'type', 'created_at', 'model_key', 'deleted_at', 'color', 'instructions', 'reasoning_effort', 'state'],
        'rowid',
        [],
    );

    // ⑤ events（存档）：`subject` / `actor` 不再外键；删房间时由代码显式删 / 置空
    rebuild(
        rt,
        'events',
        `CREATE TABLE events_new (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            at INTEGER NOT NULL,
            event TEXT NOT NULL,
            subject TEXT NOT NULL,
            actor TEXT,
            data TEXT NOT NULL,
            room_seq INTEGER NOT NULL DEFAULT 0
        )`,
        ['seq', 'at', 'event', 'subject', 'actor', 'data', 'room_seq'],
        'seq',
        [
            'CREATE INDEX IF NOT EXISTS events_subject ON events(subject, seq)',
            'CREATE INDEX IF NOT EXISTS events_event ON events(event, seq)',
            'CREATE INDEX IF NOT EXISTS events_subject_room_seq ON events(subject, room_seq)',
        ],
    );

    // ⑥ entity_links（生产 0 行，但读端 `links.list` 还在）
    rebuild(
        rt,
        'entity_links',
        `CREATE TABLE entity_links_new (
            from_id TEXT NOT NULL,
            to_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            PRIMARY KEY (from_id, to_id, kind)
        )`,
        ['from_id', 'to_id', 'kind'],
        'rowid',
        ['CREATE INDEX IF NOT EXISTS entity_links_to ON entity_links(to_id, kind)'],
    );
}
