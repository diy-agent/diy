// migration.test.ts —— 老库（rooms 一个 data 袋子）→ entities + tasks / projects。
//
// 迁移的硬要求只有三条：
//   1. 旧 id 原样保留（journal / 消息 / 会话全挂在它上面）
//   2. 任务编号按创建顺序补，且不回收
//   3. 迁移是幂等的：中途失败下次还能接着来（所以 rooms 只在全部成功后才改名留档）

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checksumDrift, checksumOf, migrationPlan, migrationVersion, migrations, missingMigrations } from '@diy-agent/migration';

import { openStore, type Store } from '../src/db';
import { TEST_PROJECT_ID, openTestStore, seedBot } from './test-store';

let dir = '';
let file = '';

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy2-migrate-'));
    file = join(dir, 'diy2.db');
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

/** 造一个「迁移前」的库：只有 rooms，没有 entities / tasks / projects */
function legacyDb(): void {
    const db = new DatabaseSync(file);
    db.exec(`
        CREATE TABLE rooms (
            id TEXT PRIMARY KEY,
            type TEXT NOT NULL,
            name TEXT NOT NULL,
            data TEXT NOT NULL,
            model_key TEXT NOT NULL,
            created_at INTEGER NOT NULL
        );
    `);
    const insert = db.prepare('INSERT INTO rooms (id, type, name, data, model_key, created_at) VALUES (?,?,?,?,?,?)');
    insert.run('proj:x', 'project', 'x', JSON.stringify({ dir: '~/git/x' }), 'm1', 1_000);
    insert.run(
        'task-a',
        'task',
        'A',
        JSON.stringify({ projectId: 'proj:x', dir: '~/git/x', status: 'todo' }),
        'm1',
        2_000,
    );
    insert.run(
        'task-b',
        'task',
        'B',
        JSON.stringify({ projectId: 'proj:x', status: 'done', closedAt: 9_000, desc: '一句话', body: '正文' }),
        'm1',
        3_000,
    );
    db.close();
}

describe('rooms → entities + tasks / projects', () => {
    it('域字段落到真列；旧 id 原样保留', () => {
        legacyDb();
        const store = openTestStore(file);
        try {
            // 测试 helper 自带一个 proj:test，这里只认迁移搬过来的那个
            expect(store.listProjects().find((item) => item.id === 'proj:x')).toEqual({
                id: 'proj:x',
                name: 'x',
                workspace: '~/git/x',
                createdAt: 1_000,
            });

            const [a, b] = store.listTasks();
            expect(a).toMatchObject({
                id: 'task-a',
                title: 'A',
                projectId: 'proj:x',
                workspace: '~/git/x',
                status: 'open', // todo 是历史值，迁成规范的两态
                closedAt: null,
                createdAt: 2_000,
            });
            expect(b).toMatchObject({
                id: 'task-b',
                status: 'closed', // done → closed
                closedAt: 9_000,
                summary: '一句话',
                body: '正文',
                workspace: null,
            });

            expect(store.entityOf('proj:x')).toEqual({ id: 'proj:x', type: 'project', createdAt: 1_000 });
            expect(store.entityOf('task-a')).toMatchObject({ type: 'task' });
        } finally {
            store.db.close();
        }
    });

    it('编号按创建顺序补 1..N；再开一次不重号', () => {
        legacyDb();
        const first = openTestStore(file);
        expect(first.listTasks().map((task) => task.number)).toEqual([1, 2]);
        first.db.close();

        const again = openTestStore(file);
        try {
            expect(again.listTasks().map((task) => task.number)).toEqual([1, 2]);
            // 新任务接着往后排，不回收
            expect(again.saveTask(input('task-c')).number).toBe(3);
        } finally {
            again.db.close();
        }
    });

    it('rooms 改名留档（不删数据），迁移完成的库再开也不重复搬', () => {
        legacyDb();
        const store = openTestStore(file);
        const tables = (
            store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
                name: string;
            }>
        ).map((row) => row.name);
        expect(tables).toContain('rooms_v0');
        expect(tables).not.toContain('rooms');
        store.db.close();
    });

    it('bad data JSON 不拦整库迁移（身份与名字保住）', () => {
        const db = new DatabaseSync(file);
        db.exec(`
            CREATE TABLE rooms (
                id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL,
                data TEXT NOT NULL, model_key TEXT NOT NULL, created_at INTEGER NOT NULL
            );
        `);
        db.prepare('INSERT INTO rooms VALUES (?,?,?,?,?,?)').run('task-bad', 'task', '坏数据', '{不是 json', 'm', 0);
        db.close();

        const store = openTestStore(file);
        try {
            expect(store.taskOf('task-bad')).toMatchObject({ title: '坏数据', status: 'open', workspace: null });
        } finally {
            store.db.close();
        }
    });

    it('bots 折成角色（bots_v0 留档）；journal_entries 折成 events（<type>.journal）', () => {
        const db = new DatabaseSync(file);
        db.exec(`
            CREATE TABLE rooms (
                id TEXT PRIMARY KEY, type TEXT NOT NULL, name TEXT NOT NULL,
                data TEXT NOT NULL, model_key TEXT NOT NULL, created_at INTEGER NOT NULL
            );
            CREATE TABLE bots (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, persona TEXT NOT NULL,
                home_entity_id TEXT NOT NULL, home_dir TEXT, model_key TEXT NOT NULL
            );
            CREATE TABLE journal_entries (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL,
                at INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL
            );
        `);
        db.prepare('INSERT INTO rooms VALUES (?,?,?,?,?,?)').run(
            'task-a',
            'task',
            'A',
            JSON.stringify({ status: 'open' }),
            'm',
            2_000,
        );
        db.prepare('INSERT INTO bots VALUES (?,?,?,?,?,?,?)').run('bot-1', 'diy', '#000', 'p', 'task-a', null, 'm');
        db.prepare('INSERT INTO journal_entries (entity_id, at, kind, text) VALUES (?,?,?,?)').run(
            'task-a',
            3_000,
            'decision',
            '选了 A',
        );
        db.close();

        const store = openTestStore(file);
        try {
            // 单行组：id / 名字原样，类型取归属容器的类型（task-a 是任务 → task），
            // persona 落进 instructions，model_key 落成角色自己的模型
            // 2026-12-09：折进的去处是 `bots` 本身（出生模板已删）。名字不存 —— 现算。
            expect(store.listBots()).toEqual([
                expect.objectContaining({
                    id: 'bot-1',
                    domainType: 'task',
                    instructions: 'p',
                    modelKey: 'm',
                }),
            ]);
            expect(store.journalOf('task-a')).toEqual([
                { seq: expect.any(Number), at: 3_000, kind: 'decision', text: '选了 A' },
            ]);
            const names = tableNames(store);
            expect(names).toContain('bots_v0');
            // 2026-11-29：`bots` 这个名字被**新的领域实例表**重新占用（028 迁移）。
            // 所以判据从「没有 bots」改成「bots 不再是老形状」——老表已留档在 bots_v0。
            if (names.includes('bots')) {
                const botCols = (store.db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>).map(
                    (column) => column.name,
                );
                expect(botCols).toContain('domain_type');
            }
            expect(names).toContain('journal_entries_v0');
            expect(names).not.toContain('journal_entries');
        } finally {
            store.db.close();
        }
    });

    it('同类型同人格的 bot 合成一个角色；会话键跟着改（旧列名 bot_id 也改过来）', () => {
        const db = new DatabaseSync(file);
        db.exec(`
            CREATE TABLE entities (id TEXT PRIMARY KEY, type TEXT NOT NULL, created_at INTEGER NOT NULL);
            CREATE TABLE bots (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, color TEXT NOT NULL, persona TEXT NOT NULL,
                home_entity_id TEXT NOT NULL, home_dir TEXT, model_key TEXT NOT NULL
            );
            CREATE TABLE session_state (
                entity_id TEXT NOT NULL, bot_id TEXT NOT NULL, turn INTEGER NOT NULL,
                collapsed INTEGER NOT NULL, entries TEXT NOT NULL, usage TEXT,
                log_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
                PRIMARY KEY (entity_id, bot_id)
            );
            CREATE TABLE entity_items (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, entity_id TEXT NOT NULL, item TEXT NOT NULL, at INTEGER NOT NULL
            );
        `);
        for (const [id, name] of [
            ['task:t1', '任务一'],
            ['task:t2', '任务二'],
        ] as const) {
            db.prepare('INSERT INTO entities VALUES (?,?,?)').run(id, 'task', 1);
            // 两份「每个任务一个 bot」：人格一模一样 —— 真库里 27 个 task bot 就是这样
            db.prepare('INSERT INTO bots VALUES (?,?,?,?,?,?,?)').run(
                `bot-${id}`,
                name,
                '#000',
                '任务视角：做完要能自己验',
                id,
                null,
                // 占位键：当年的「没配置」写法，迁移时必须落成 null
                'none@none/none',
            );
        }
        // 会话挂在被合并掉的那个 id 上（t2 的 bot）
        db.prepare('INSERT INTO session_state VALUES (?,?,?,?,?,?,?,?)').run(
            'task:t2',
            'bot-task:t2',
            3,
            0,
            JSON.stringify([]),
            null,
            0,
            1,
        );
        // 历史消息：每个旧 bot 各一条。合并后 UI 按「消息 author.id ∈ 当前成员」显示，
        // 不重写就会整段消失（数据在、看不见）—— 2026-11-26 实测。
        for (const botId of ['bot-task:t1', 'bot-task:t2']) {
            db.prepare('INSERT INTO entity_items (entity_id, item, at) VALUES (?,?,?)').run(
                'task:t2',
                JSON.stringify({
                    id: `m-${botId}`,
                    type: 'chat',
                    author: { id: botId, role: 'bot' },
                    data: { text: 'x' },
                }),
                1_000,
            );
        }
        db.close();

        const store = openTestStore(file);
        try {
            const roles = store.listBots();
            expect(roles).toHaveLength(1);
            // id 复用组内最早那行（会话键因此能原地改过去）
            expect(roles[0]).toMatchObject({
                id: 'bot-task:t1',
                domainType: 'task',
                instructions: '任务视角：做完要能自己验',
            });
            // 当年的占位键 `none@none/none` 不该变成模型（空 = 继续继承，所以读出来是缺省）
            expect(roles[0]?.modelKey).toBeUndefined();
            // 会话键从 bot-task:t2 改成了它合并后的角色 id（文件也一起改名，见 renameSessionJournals）
            expect(store.sessionJournal('bot-task:t1').load()?.turn).toBe(3);
            // 历史消息的 author.id 也要跟着换成合并后的角色 id（否则 UI 对不上成员、整段隐藏）
            const items = store.itemsOf('task:t2', 0) as Array<{ author?: { id: string } }>;
            expect(items.map((item) => item.author?.id)).toEqual(['bot-task:t1', 'bot-task:t1']);
            // 旧表已在迁移末尾退役：会话真源是 `.jsonl`
            expect(tableNames(store)).not.toContain('session_state');
            const names = tableNames(store);
            expect(names).toContain('bots_v0');
            // 2026-11-29：`bots` 这个名字被**新的领域实例表**重新占用（028 迁移）。
            // 所以判据从「没有 bots」改成「bots 不再是老形状」——老表已留档在 bots_v0。
            if (names.includes('bots')) {
                const botCols = (store.db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>).map(
                    (column) => column.name,
                );
                expect(botCols).toContain('domain_type');
            }
        } finally {
            store.db.close();
        }
    });
});

describe('占位模型键 none@none/none', () => {
    /*
     * 当年拿它表示「没配模型」，却被写进了库：界面上会拼成「none · none@none」看着像配好了，
     * 发出去必失败。
     *
     * 2026-12-09 起这条清理并进 064（值的落点从 `bot_profiles.model_key` 搬到 `bots.model_key`），
     * 所以直接打那条迁移，而不是靠「重开库时再跑一遍」—— 迁移是一次性的，重开不会再跑。
     */
    it('存量占位值被 064 清成 null', () => {
        const raw = new DatabaseSync(file);
        raw.exec(`
            CREATE TABLE bots (
                id TEXT PRIMARY KEY, profile_id TEXT, domain_type TEXT NOT NULL, domain_id TEXT,
                created_at INTEGER NOT NULL, model_key TEXT, deleted_at INTEGER,
                color TEXT, instructions TEXT, reasoning_effort TEXT
            );
        `);
        raw.prepare('INSERT INTO bots (id, domain_type, created_at, model_key) VALUES (?,?,?,?)').run(
            'bot-x',
            'project',
            1,
            'none@none/none',
        );
        const runtime = {
            db: raw,
            hasTable: (name: string) =>
                raw.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined,
            columns: (table: string) =>
                new Set((raw.prepare(`pragma table_info("${table}")`).all() as Array<{ name: string }>).map((r) => r.name)),
            log: () => undefined,
        } as never;
        const migration = migrations.find((item) => item.id === 'drop-bot-profiles');
        expect(migration).toBeDefined();
        migration?.up(runtime);
        const row = raw.prepare("SELECT model_key FROM bots WHERE id = 'bot-x'").get() as { model_key: string | null };
        raw.close();
        expect(row.model_key).toBeNull();
    });
});

describe('070：存量 asks 回填成事件（u233 第 2 步）', () => {
    /*
     * `asks` 是唯一「删了不能从事件流重建」的表。第 1 步（双写）只覆盖新写入，
     * 存量那 448 行还是只有表 —— 不补这一刀，第 4 步删表就等于把历史提问扔掉。
     */
    function seedAsks(): { db: DatabaseSync; runtime: never; close: () => void } {
        const db = new DatabaseSync(file);
        db.exec(`
            CREATE TABLE entities (id TEXT PRIMARY KEY, type TEXT NOT NULL, created_at INTEGER NOT NULL);
            CREATE TABLE events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event TEXT NOT NULL,
                subject TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
                actor TEXT, data TEXT NOT NULL
            );
            CREATE TABLE asks (
                ask_id TEXT PRIMARY KEY, entity_id TEXT NOT NULL, at INTEGER NOT NULL,
                request TEXT NOT NULL, state TEXT NOT NULL, answer TEXT, reason TEXT, settled_at INTEGER
            );
        `);
        db.prepare('INSERT INTO entities (id, type, created_at) VALUES (?,?,?)').run('room-1', 'task', 1);
        const insert = db.prepare(
            'INSERT INTO asks (ask_id, entity_id, at, request, state, answer, reason, settled_at) VALUES (?,?,?,?,?,?,?,?)',
        );
        const request = JSON.stringify({ askId: 'x', questions: [{ id: 'q1', question: '选？', kind: 'choice' }] });
        // 三种终态 + 一条 pending
        insert.run('a-answered', 'room-1', 100, request, 'answered', JSON.stringify({ answers: [] }), null, 250);
        insert.run('a-expired', 'room-1', 200, request, 'expired', null, '被新提问顶掉', 350);
        insert.run('a-cancelled', 'room-1', 300, request, 'cancelled', null, '人撤回了', 450);
        insert.run('a-pending', 'room-1', 400, request, 'pending', null, null, null);

        const runtime = {
            db,
            transaction: (fn: () => unknown) => fn(),
            hasTable: (name: string) =>
                db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined,
            columns: (table: string) =>
                new Set((db.prepare(`pragma table_info("${table}")`).all() as Array<{ name: string }>).map((r) => r.name)),
            log: () => undefined,
        } as never;
        return { db, runtime, close: () => db.close() };
    }

    it('每行产出 asked + 终态；pending 只有 asked', () => {
        const { db, runtime, close } = seedAsks();
        migrations.find((item) => item.id === 'asks-into-events')?.up(runtime);
        const rows = db
            .prepare("SELECT event, json_extract(data, '$.askId') AS askId FROM events ORDER BY seq ASC")
            .all() as Array<{ event: string; askId: string }>;
        close();

        expect(rows.filter((row) => row.event === 'ask.asked')).toHaveLength(4);
        expect(rows.filter((row) => row.event === 'ask.answered').map((row) => row.askId)).toEqual(['a-answered']);
        // expired 与 cancelled 都是终态，但**状态写进 data.state**：
        // 派生时少了它，「过期」会被误判成「撤回」，界面上两种卡片长得不一样
        expect(rows.filter((row) => row.event === 'ask.cancelled').map((row) => row.askId).sort()).toEqual([
            'a-cancelled',
            'a-expired',
        ]);
    });

    it('派生出的状态与表逐行一致（含 expired / cancelled 的区分）', () => {
        const { db, runtime, close } = seedAsks();
        migrations.find((item) => item.id === 'asks-into-events')?.up(runtime);
        const bad = db
            .prepare(
                `WITH asked AS (SELECT json_extract(data,'$.askId') id FROM events WHERE event='ask.asked'),
                      ans   AS (SELECT json_extract(data,'$.askId') id FROM events WHERE event='ask.answered'),
                      can   AS (SELECT json_extract(data,'$.askId') id,
                                       COALESCE(json_extract(data,'$.state'),'cancelled') st
                                  FROM events WHERE event='ask.cancelled')
                 SELECT COUNT(*) AS n FROM asks a
                  LEFT JOIN asked q ON q.id = a.ask_id
                  LEFT JOIN ans   n ON n.id = a.ask_id
                  LEFT JOIN can   c ON c.id = a.ask_id
                  WHERE q.id IS NULL
                     OR a.state <> CASE
                          WHEN n.id IS NOT NULL THEN 'answered'
                          WHEN c.id IS NOT NULL THEN c.st
                          ELSE 'pending' END`,
            )
            .get() as { n: number };
        close();
        expect(Number(bad.n)).toBe(0);
    });

    it('幂等：已经回填过的 askId 不再重复写', () => {
        const { db, runtime, close } = seedAsks();
        const migration = migrations.find((item) => item.id === 'asks-into-events');
        migration?.up(runtime);
        const first = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'ask.%'").get() as { n: number }).n;
        migration?.up(runtime);
        const second = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'ask.%'").get() as { n: number }).n;
        close();
        expect(second).toBe(first);
    });

    it('实体不存在的 ask 写不进事件（外键），跳过而不是让迁移失败', () => {
        const { db, runtime, close } = seedAsks();
        db.prepare(
            'INSERT INTO asks (ask_id, entity_id, at, request, state) VALUES (?,?,?,?,?)',
        ).run('a-orphan', 'room-gone', 500, JSON.stringify({ askId: 'orphan' }), 'pending');
        expect(() => migrations.find((item) => item.id === 'asks-into-events')?.up(runtime)).not.toThrow();
        close();
    });
});

function input(id: string) {
    return {
        id,
        title: id,
        summary: '',
        body: '',
        projectId: TEST_PROJECT_ID,
        workspace: null,
        status: 'open',
        closedAt: null,
        modelKey: 'm',
    };
}

function tableNames(store: Store): string[] {
    return (
        store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
            name: string;
        }>
    ).map((row) => row.name);
}

describe('启动闸门只认版本表（2026-11-27 病根回归）', () => {
    // 病根：闸门曾用 migrationPlan().some(!done) 判「有待迁移」——
    // done() 是**数据体检**（「这张表还在吗」「还有占位值吗」），数据一变就可能变回 false，
    // 于是已迁完的库每次启动都落回迁移页，而点「开始迁移」又被 run() 跳过（已记账不重跑）→ 真卡死。
    // 现在的契约：版本表说「跑过没有」，done() 只说「数据长得像不像」。
    it('已记账的迁移即使 done() 为 false，也不算待迁移', () => {
        const first = openTestStore(file);
        first.db.close();

        // 造一条「已记账、但数据体检不过」的状态：把 bots 改名，
        // 003-create-tables 的 done() 就会认为「表不在」→ 旧闸门判 pending。
        const raw = new DatabaseSync(file);
        raw.exec('ALTER TABLE bots RENAME TO bots_moved');
        const recorded = new Set(
            (raw.prepare('SELECT id FROM schema_migrations').all() as Array<{ id: string }>).map((row) => row.id),
        );
        const plan = migrationPlan(raw);
        const notDone = plan.filter((item) => !item.done).map((item) => item.step);
        expect(notDone.length).toBeGreaterThan(0);
        // 版本表全在 → 不该拦启动
        expect(missingMigrations(raw)).toEqual([]);
        expect(plan.every((item) => item.recorded === recorded.has(item.step))).toBe(true);
        raw.close();
    });

    it('库里多出来的记账（跑过别的分支）算 unknown，不算 applied、也不拦启动', () => {
        const first = openTestStore(file);
        first.db.close();

        const raw = new DatabaseSync(file);
        raw.prepare('INSERT INTO schema_migrations (id, title, applied_at, baseline) VALUES (?,?,?,0)').run(
            'from-another-branch',
            '别的分支的迁移',
            Date.now(),
        );
        const version = migrationVersion(raw);
        expect(version.unknown).toEqual(['from-another-branch']);
        expect(version.applied).toBe(version.total);
        expect(missingMigrations(raw)).toEqual([]);
        raw.close();
    });
});

describe('迁移指纹（Flyway 式 checksum）', () => {
    it('记账时写入当前文件指纹；库里的指纹被改过 → drift 报出来', () => {
        const store = openTestStore(file);
        try {
            const row = store.db.prepare("SELECT checksum FROM schema_migrations WHERE id = 'create-tables'").get() as {
                checksum: string | null;
            };
            expect(row.checksum).toMatch(/^[0-9a-f]{16}$/);
            expect(checksumDrift(store.db)).toEqual([]);

            // 模拟「文件跑过之后被改了」：库里的指纹与当前代码对不上
            store.db
                .prepare("UPDATE schema_migrations SET checksum = 'deadbeefdeadbeef' WHERE id = 'create-tables'")
                .run();
            expect(checksumDrift(store.db)).toEqual([
                { id: 'create-tables', recorded: 'deadbeefdeadbeef', current: checksumOf('create-tables') },
            ]);
        } finally {
            store.db.close();
        }
    });
});

describe('迁移的 done() 不能因为表被后来的迁移删掉就抛错（2026-12-05 实测）', () => {
    // 病根：`plan` 会把**每一条**迁移的 `done()` 都调一遍来算「哪些还要跑」，
    // 而 051 把旧工作流的表（workflow_templates / workflow_runs / step_runs）整个删了。
    // 039 / 040 / 041 / 042 / 043 / 044 / 045 这些老迁移的 done() 还在查那几张表 →
    // 一张新库在**首次启动**就抛 `no such table: workflow_templates`，整个库打不开
    // （用户 2026-12-05 报的「读不到库」）。
    //
    // 锁的不只是某一条：所有迁移的 done() 在「旧表已删」的库上都必须跑得通。
    it('新库（旧工作流表已删）上把全部 done() 调一遍，一条都不许抛', () => {
        const store = openStore(file);
        try {
            const gone = (store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
                name: string;
            }>).map((row) => row.name);
            // 前提成立：051 真的把旧表删了（删不掉就说明这条回归测的是空气）
            expect(gone).not.toContain('workflow_templates');
            expect(gone).not.toContain('workflow_runs');
            expect(gone).not.toContain('step_runs');

            // 不抛就是通过；顺带确认没有「因为查不到表就把自己算成待迁移」
            expect(() => migrationPlan(store.db)).not.toThrow();
            expect(missingMigrations(store.db)).toEqual([]);
        } finally {
            store.db.close();
        }
    });
});

describe('迁移的 plan.rows() 也不能因为列还没加就抛错（2026-12-10 实测）', () => {
    // 病根：064 形状的老库还没有 `task_units.requirement`，而 069 的 `plan.rows()` 直接
    // `SELECT ... WHERE requirement ...`。迁移页会把**每一条**迁移的 `rows()` / `done()`
    // 都调一遍，只要一条抛错，`/api/migrate/state` 就整包返回 error，页面只剩
    // 「读不到库：no such column: requirement」—— 连「开始迁移」按钮都点不到
    // （用户 2026-12-10 的 64/69 生产库就卡在这里）。
    it('老库（没有 requirement / plan / checks / owner）上 migrationPlan 不抛', () => {
        const raw = new DatabaseSync(file);
        raw.exec(`
            CREATE TABLE task_units (
                task_id    TEXT NOT NULL,
                id         TEXT NOT NULL,
                title      TEXT NOT NULL,
                body       TEXT NOT NULL DEFAULT '',
                status     TEXT NOT NULL DEFAULT 'open',
                parent_id  TEXT,
                seq        INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                accept TEXT NOT NULL DEFAULT '',
                source_message_id TEXT NOT NULL DEFAULT '',
                kind TEXT NOT NULL DEFAULT 'need',
                number INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (task_id, id)
            );
        `);
        const insert = raw.prepare(
            'INSERT INTO task_units (task_id, id, title, parent_id, seq, created_at, updated_at) VALUES (?,?,?,?,?,?,?)',
        );
        insert.run('t1', 'u1', '要导出', null, 1, 1, 1);
        insert.run('t1', 'u2', '子项', 'u1', 2, 2, 2);

        try {
            // 不抛就是通过：这条库里跑不跑得通，决定人能不能看到迁移页
            const plan = migrationPlan(raw);
            const item = plan.find((entry) => entry.step === 'unit-requirement-from-title');
            // 列不在 = 「没有可搬的源」，用 -1 表达；0 会被读成「查过了，一条都不用搬」
            expect(item?.rows).toBe(-1);
            expect(item?.recorded).toBe(false);
            expect(missingMigrations(raw)).toContain('unit-requirement-from-title');
        } finally {
            raw.close();
        }
    });
});
