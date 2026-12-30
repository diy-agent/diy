// test-store.ts —— 测试用的 `openStore`：多一个已经建好的项目。
//
// 2026-12-02 起 `tasks.project_id` 是硬约束（没有项目就不成一个任务，见
// `039-task-project-required`）—— 测试里那些「随手建个任务」的用例也得有个项目挂。
// 与其在 130 多处用例里各写一遍建项目，不如把这份前置收进一个 helper：
//   · 测试真正关心的东西（会话 / 投递 / 账本）不以项目为变量；
//   · 需要测「没归属会怎样」的用例，自己传一个别的 id 或直接调 store。

import { openStore } from '../src/db';
import type { OpenStoreOptions, Store } from '../src/db';

/** 测试里的默认项目：所有用例共用同一个 id，断言时能直接引用 */
export const TEST_PROJECT_ID = 'proj:test';

export function openTestStore(file = ':memory:', options: OpenStoreOptions = {}): Store {
    const store = openStore(file, options);
    if (store.projectOf(TEST_PROJECT_ID) === undefined) {
        store.saveProject({ id: TEST_PROJECT_ID, name: '测试项目', dir: '/tmp/test-project', createdAt: 0 });
    }
    return store;
}

/**
 * 往 `bots` 表塞一行（2026-12-09：出生模板 `bot_profiles` 已删，测试也不再需要先建模板）。
 *
 * 名字 / 颜色 / 人格 / 模型都是这一行的字段 —— 名字仍然「不存」（真源在依附对象上），
 * 但测试直接写死一个显示名更省事，`botIdentitiesOf` 那条路另有测试盯着。
 */
export function seedBot(
    store: Store,
    bot: {
        id: string;
        type?: string;
        domainId?: string;
        color?: string;
        instructions?: string;
        modelKey?: string | null;
        reasoningEffort?: string | null;
        deletedAt?: number | null;
        /** project bot 必填非空（迁移 156）；缺省给测试目录 */
        rootDir?: string | null;
    },
): void {
    // 身份表 2026-12-11（u249）删了：不再先插 `entities`，`bots` 一行既说「它是 bot」
    // 也说「它的领域类型是什么」（`bots.type`）
    const type = bot.type ?? 'project';
    const rootDir = bot.rootDir !== undefined ? bot.rootDir : type === 'project' ? '/tmp/test-project' : null;
    store.db
        .prepare(
            'INSERT OR REPLACE INTO agent_bots (id, type, domain_id, model_key, deleted_at, color, instructions, reasoning_effort, root_dir) VALUES (?,?,?,?,?,?,?,?,?)',
        )
        .run(
            bot.id,
            type,
            bot.domainId ?? null,
            bot.modelKey === undefined || bot.modelKey === '' ? null : bot.modelKey,
            bot.deletedAt ?? null,
            bot.color ?? '#000',
            bot.instructions ?? '',
            bot.reasoningEffort ?? null,
            rootDir,
        );
}

/**
 * 事件流的行数：2026-12-12（u254）起**停写**，迁移 101（u271）起**表也删了**。
 *
 * 所以「一条都没有」的最强判据是表不存在 —— 老库重放场景下表可能还在，那时按行数算。
 * 守卫用例（`events-frozen` / `db.test`）本就只想钉「别再往事件流里写」。
 */
export function eventsRowCount(store: Store): number {
    const exists = store.db
        .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = 'events'")
        .get();
    if (exists === undefined) return 0;
    return Number((store.db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n);
}

/** 测试专用：把 157（work-naming）改名后的 schema 摆回 156 形态（work_tasks / task_id / parent_task_id） */
export function rewindWorkNaming(store: Store): void {
    const db = store.db;
    const hasTable = (name: string): boolean =>
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const colsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    const renameIndex = (from: string, to: string): void => {
        const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(from) as
            | { sql?: string }
            | undefined;
        if (row?.sql === undefined || row.sql === null) return;
        db.exec(`DROP INDEX "${from}"`);
        db.exec(row.sql.replace(new RegExp(`^(CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)${from}(?=\\s|$)`), `$1${to}`));
    };
    if (hasTable('work_works') && !hasTable('work_tasks')) db.exec('ALTER TABLE work_works RENAME TO work_tasks');
    if (hasTable('work_items') && colsOf('work_items').has('work_id') && !colsOf('work_items').has('task_id')) {
        db.exec('ALTER TABLE work_items RENAME COLUMN work_id TO task_id');
    }
    if (hasTable('work_flow_events') && colsOf('work_flow_events').has('work_id')) {
        db.exec('ALTER TABLE work_flow_events RENAME COLUMN work_id TO task_id');
    }
    if (hasTable('work_delegation_events') && colsOf('work_delegation_events').has('parent_work_id')) {
        db.exec('ALTER TABLE work_delegation_events RENAME COLUMN parent_work_id TO parent_task_id');
    }
    renameIndex('work_works_project', 'work_tasks_project');
    renameIndex('work_items_work', 'work_items_task');
    renameIndex('work_flow_events_work', 'work_flow_events_task');
    if (hasTable('work_counters')) db.prepare("UPDATE work_counters SET scope = 'task' WHERE scope = 'work'").run();
}

/** 测试专用：把 rewind 过的 schema 再前推到 157 形态（work_works / work_id / parent_work_id） */
export function applyWorkNaming(store: Store): void {
    const db = store.db;
    const hasTable = (name: string): boolean =>
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const colsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    const renameIndex = (from: string, to: string): void => {
        const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(from) as
            | { sql?: string }
            | undefined;
        if (row?.sql === undefined || row.sql === null) return;
        db.exec(`DROP INDEX "${from}"`);
        db.exec(row.sql.replace(new RegExp(`^(CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)${from}(?=\\s|$)`), `$1${to}`));
    };
    if (hasTable('work_tasks') && !hasTable('work_works')) db.exec('ALTER TABLE work_tasks RENAME TO work_works');
    if (hasTable('work_items') && colsOf('work_items').has('task_id')) {
        db.exec('ALTER TABLE work_items RENAME COLUMN task_id TO work_id');
    }
    if (hasTable('work_flow_events') && colsOf('work_flow_events').has('task_id')) {
        db.exec('ALTER TABLE work_flow_events RENAME COLUMN task_id TO work_id');
    }
    if (hasTable('work_delegation_events') && colsOf('work_delegation_events').has('parent_task_id')) {
        db.exec('ALTER TABLE work_delegation_events RENAME COLUMN parent_task_id TO parent_work_id');
    }
    renameIndex('work_tasks_project', 'work_works_project');
    renameIndex('work_items_task', 'work_items_work');
    renameIndex('work_flow_events_task', 'work_flow_events_work');
    if (hasTable('work_counters')) db.prepare("UPDATE work_counters SET scope = 'work' WHERE scope = 'task'").run();
}

/** 测试专用：把 159（legacy-cleanup）删掉的四样摆回 157 形态（work_links / chat_focus_work / pinned_at / assignee_bot_id） */
export function rewindLegacyCleanup(store: Store): void {
    const db = store.db;
    const hasTable = (name: string): boolean =>
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const colsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    db.exec(
        'CREATE TABLE IF NOT EXISTS work_links (' +
            'from_id TEXT NOT NULL, to_id TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (from_id, to_id, kind))',
    );
    db.exec('CREATE INDEX IF NOT EXISTS work_links_to ON work_links(to_id, kind)');
    db.exec(
        'CREATE TABLE IF NOT EXISTS chat_focus_work (chat_id TEXT PRIMARY KEY, work_id TEXT NOT NULL, at INTEGER NOT NULL)',
    );
    db.exec('CREATE INDEX IF NOT EXISTS chat_focus_work_work ON chat_focus_work(work_id)');
    if (hasTable('work_works') && !colsOf('work_works').has('pinned_at')) {
        db.exec('ALTER TABLE work_works ADD COLUMN pinned_at INTEGER');
    }
    if (hasTable('work_items') && !colsOf('work_items').has('assignee_bot_id')) {
        db.exec('ALTER TABLE work_items ADD COLUMN assignee_bot_id TEXT');
    }
}

/**
 * 测试专用：按 **157 命名**（`work_id` / `parent_work_id`）重建 162 删掉的四张旧表。
 *
 * 给历史迁移（151 / 153 / 154 / 157，以及 162 自己的数据搬迁测试）用；
 * 后续需要 156 形态的用例再接 `rewindWorkNaming(store)`。
 */
export function recreateLegacyWorkTables(store: Store): void {
    store.db.exec(`
        CREATE TABLE IF NOT EXISTS work_worker_leases (
            id            TEXT PRIMARY KEY,
            work_id       TEXT NOT NULL,
            parent_bot_id TEXT NOT NULL,
            worker_bot_id TEXT NOT NULL,
            session_id    TEXT NOT NULL,
            fencing_token INTEGER NOT NULL,
            status        TEXT NOT NULL DEFAULT 'active',
            heartbeat_at  INTEGER NOT NULL,
            expires_at    INTEGER NOT NULL,
            created_at    INTEGER NOT NULL,
            updated_at    INTEGER NOT NULL,
            ended_at      INTEGER
        );
        CREATE UNIQUE INDEX IF NOT EXISTS work_worker_leases_active
            ON work_worker_leases(work_id) WHERE status = 'active';
        CREATE INDEX IF NOT EXISTS work_worker_leases_work ON work_worker_leases(work_id, status);
        CREATE TABLE IF NOT EXISTS work_delegations (
            id                 TEXT PRIMARY KEY,
            lease_id           TEXT NOT NULL,
            parent_workitem_id TEXT,
            request_id         TEXT NOT NULL,
            revision           INTEGER NOT NULL DEFAULT 1,
            attempt            INTEGER NOT NULL DEFAULT 1,
            review_state       TEXT NOT NULL DEFAULT 'not_requested'
                CHECK (review_state IN ('not_requested','pending','approved','rejected','merged','abandoned')),
            created_at         INTEGER NOT NULL,
            updated_at         INTEGER NOT NULL,
            UNIQUE (lease_id, request_id)
        );
        CREATE INDEX IF NOT EXISTS work_delegations_lease ON work_delegations(lease_id, created_at);
        CREATE TABLE IF NOT EXISTS work_delegation_events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            event_id TEXT NOT NULL UNIQUE,
            delegation_id TEXT NOT NULL,
            parent_work_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            reply_to TEXT,
            artifact_version INTEGER,
            attempt INTEGER NOT NULL,
            at INTEGER NOT NULL,
            data TEXT
        );
        CREATE INDEX IF NOT EXISTS work_delegation_events_parent ON work_delegation_events(parent_work_id, seq);
        CREATE INDEX IF NOT EXISTS work_delegation_events_delegation ON work_delegation_events(delegation_id, seq);
        CREATE TABLE IF NOT EXISTS work_flow_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            work_id TEXT NOT NULL,
            at INTEGER NOT NULL,
            kind TEXT NOT NULL,
            from_stage TEXT,
            to_stage TEXT,
            flow_id TEXT NOT NULL,
            "by" TEXT NOT NULL,
            reason TEXT
        );
        CREATE INDEX IF NOT EXISTS work_flow_events_work ON work_flow_events(work_id, at);
        CREATE TRIGGER IF NOT EXISTS work_flow_events_no_update BEFORE UPDATE ON work_flow_events
            BEGIN SELECT RAISE(ABORT, 'work_flow_events is append-only'); END;
        CREATE TRIGGER IF NOT EXISTS work_flow_events_no_delete BEFORE DELETE ON work_flow_events
            BEGIN SELECT RAISE(ABORT, 'work_flow_events is append-only'); END;
    `);
}

/**
 * 测试专用：把当前（162 之后）的 schema 摆回 162 之前的迁移面：
 * 删 `work_events` + `work_works` 上 162 新增的执行者/评审列，并重建四张旧表（157 命名）。
 */
export function rewindWorkModelCollapse(store: Store): void {
    const db = store.db;
    const colsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    db.exec('DROP TABLE IF EXISTS work_events');
    const worksCols = colsOf('work_works');
    for (const column of [
        'worker_bot_id',
        'worker_session_id',
        'fencing_token',
        'worker_status',
        'worker_heartbeat_at',
        'worker_expires_at',
        'worker_started_at',
        'worker_ended_at',
        'review_state',
        'review_request_id',
        'review_revision',
    ]) {
        if (worksCols.has(column)) db.exec(`ALTER TABLE work_works DROP COLUMN ${column}`);
    }
    recreateLegacyWorkTables(store);
}

/** 测试专用：把 rewind 过的 157 形态按 159 删四样（等价 legacy-cleanup 的 up） */
export function applyLegacyCleanup(store: Store): void {
    const db = store.db;
    const hasTable = (name: string): boolean =>
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const colsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    if (hasTable('work_links')) db.exec('DROP TABLE work_links');
    if (hasTable('chat_focus_work')) db.exec('DROP TABLE chat_focus_work');
    if (hasTable('work_works') && colsOf('work_works').has('pinned_at')) {
        db.exec('ALTER TABLE work_works DROP COLUMN pinned_at');
    }
    if (hasTable('work_items') && colsOf('work_items').has('assignee_bot_id')) {
        db.exec('ALTER TABLE work_items DROP COLUMN assignee_bot_id');
    }
}
