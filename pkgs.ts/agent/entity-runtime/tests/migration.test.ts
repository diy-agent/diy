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

import {
    checksumDrift,
    checksumOf,
    migrationPlan,
    migrationVersion,
    migrations,
    missingMigrations,
} from '@diy-agent/migration';

import { eventTargetOf } from '@diy-agent/protocol';
import { openStore, type Store } from '../src/db';
import { TEST_PROJECT_ID, openTestStore } from './test-store';

let dir = '';
let file = '';

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy-migrate-'));
    file = join(dir, 'diy.db');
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
    it('域字段落到真列；旧 id 原样保留', async () => {
        legacyDb();
        const store = openTestStore(file);
        try {
            // 测试 helper 自带一个 proj:test，这里只认迁移搬过来的那个
            expect(store.listProjects().find((item) => item.id === 'proj:x')).toEqual({
                id: 'proj:x',
                name: 'x',
                dir: '~/git/x',
                createdAt: 1_000,
            });

            const [a, b] = store.listTasks();
            expect(a).toMatchObject({
                id: 'task-a',
                title: 'A',
                projectId: 'proj:x',
                dir: '~/git/x',
                status: 'open', // todo 是历史值，迁成规范的两态
                closedAt: null,
                createdAt: 2_000,
            });
            expect(b).toMatchObject({
                id: 'task-b',
                status: 'closed', // done → closed
                closedAt: 9_000,
                dir: null,
            });

            expect(store.entityOf('proj:x')).toEqual({ id: 'proj:x', type: 'project', createdAt: 1_000 });
            expect(store.entityOf('task-a')).toMatchObject({ type: 'task' });
        } finally {
            store.db.close();
        }
    });

    it('编号按创建顺序补 1..N；再开一次不重号', async () => {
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

    it('rooms 改名后不留档（数据已进 tasks / projects），迁移完成的库再开也不重复搬', async () => {
        legacyDb();
        const store = openTestStore(file);
        const tables = (
            store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{
                name: string;
            }>
        ).map((row) => row.name);
        // 迁移 101（u271）把留档表删了：老 `rooms` 的行早搬进 `tasks` / `projects`，
        // 留档表只是对账用的快照，对账做完就删（u259 的口径）。
        expect(tables).not.toContain('rooms_v0');
        expect(tables).not.toContain('rooms');
        store.db.close();
    });

    it('bad data JSON 不拦整库迁移（身份与名字保住）', async () => {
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
            expect(store.taskOf('task-bad')).toMatchObject({ title: '坏数据', status: 'open', dir: null });
        } finally {
            store.db.close();
        }
    });

    it('bots 折成角色（bots_v0 留档）；journal_entries 折成 events（<type>.journal）', async () => {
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
            // 2026-12-16（#11）：全量迁移跑完后 bot id 已换成独立 UUIDv7，旧 id 落在 domain_id 上
            // 批 11 / u43：task bot 已被迁移 150 软删（listBots 不返回）—— 直接查行验折叠结果
            expect(store.listBots()).toHaveLength(0);
            const raw = store.db.prepare('SELECT * FROM agent_bots WHERE domain_id = ?').get('bot-1') as
                | Record<string, unknown>
                | undefined;
            expect(raw).toMatchObject({ domain_id: 'bot-1', type: 'task', instructions: 'p', model_key: 'm' });
            expect(raw?.['id']).not.toBe('bot-1');
            expect(raw?.['deleted_at']).not.toBeNull();
            expect(store.journalOf('task-a', 24)).toEqual([
                { seq: expect.any(Number), at: 3_000, kind: 'decision', text: '选了 A' },
            ]);
            const names = tableNames(store);
            expect(names).not.toContain('bots_v0'); // 迁移 101 删掉留档表
            // 2026-11-29：`bots` 这个名字被**新的领域实例表**重新占用（028 迁移）。
            // 所以判据从「没有 bots」改成「bots 不再是老形状」——老表已留档在 bots_v0。
            if (names.includes('bots')) {
                const botCols = (store.db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>).map(
                    (column) => column.name,
                );
                // 2026-12-16（#11）最终形状：`type` + `domain_id`（归属列回来了，但 id 是独立 UUIDv7）
                expect(botCols).toContain('type');
                expect(botCols).toContain('domain_id');
            }
            expect(names).not.toContain('journal_entries_v0');
            expect(names).not.toContain('journal_entries');
        } finally {
            store.db.close();
        }
    });

    it('同类型同人格的 bot 合成一个角色；会话键跟着改（旧列名 bot_id 也改过来）', async () => {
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
            // 批 11 / u43：task bot 已被迁移 150 软删（listBots 不返回）—— 直接查行验折叠结果
            expect(store.listBots()).toHaveLength(0);
            const raw = store.db.prepare('SELECT * FROM agent_bots WHERE domain_id = ?').get('bot-task:t1') as
                | Record<string, unknown>
                | undefined;
            expect(raw).toBeDefined();
            // 2026-12-16（#11）：id 换成独立 UUIDv7，旧 id 落在 domain_id 上（全量迁移跑完后）
            const botId = String(raw?.['id'] ?? '');
            expect(botId).not.toBe('bot-task:t1');
            expect(raw).toMatchObject({
                domain_id: 'bot-task:t1',
                type: 'task',
                instructions: '任务视角：做完要能自己验',
            });
            expect(raw?.['deleted_at']).not.toBeNull();
            // 当年的占位键 `none@none/none` 不该变成模型（空 = 继续继承）
            expect(raw?.['model_key']).toBeNull();
            // 会话键从 bot-task:t2 改成了它合并后的角色 id（文件也一起改名，见 renameSessionJournals）
            expect(store.sessionJournal(botId).load()?.turn).toBe(3);
            // 历史消息的 author.id 也要跟着换成合并后的角色 id（否则 UI 对不上成员、整段隐藏）
            // 2026-12-16（#11）：再换成脱钩后的新 bot id
            const items = store.itemsOf('task:t2', 0) as Array<{ author?: { id: string } }>;
            expect(items.map((item) => item.author?.id)).toEqual([botId, botId]);
            // 旧表已在迁移末尾退役：会话真源是 `.jsonl`
            expect(tableNames(store)).not.toContain('session_state');
            const names = tableNames(store);
            expect(names).not.toContain('bots_v0'); // 迁移 101 删掉留档表
            // 2026-11-29：`bots` 这个名字被**新的领域实例表**重新占用（028 迁移）。
            // 所以判据从「没有 bots」改成「bots 不再是老形状」——老表已留档在 bots_v0。
            if (names.includes('bots')) {
                const botCols = (store.db.prepare('PRAGMA table_info(bots)').all() as Array<{ name: string }>).map(
                    (column) => column.name,
                );
                // 2026-12-16（#11）最终形状：`type` + `domain_id`（归属列回来了，但 id 是独立 UUIDv7）
                expect(botCols).toContain('type');
                expect(botCols).toContain('domain_id');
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
    it('存量占位值被 064 清成 null', async () => {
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
                new Set(
                    (raw.prepare(`pragma table_info("${table}")`).all() as Array<{ name: string }>).map((r) => r.name),
                ),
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

describe('064 的 room_members 改写（2026-12-09，#34 报的缺口）', () => {
    /*
     * 现场：029 把 botId 从「profile id」换成「实例 id」时**只改了 deliveries 与会话文件名，
     * 没改 room_members**。于是老库里 `room_members.bot_id = bot_profiles.id`，064 一删
     * 模板表就悬空 → `orphan-room-members-bot`（error 级）→ 迁移 worker 回滚，库进不去。
     *
     * 实测样本（#34 的 lab 库）：3 条悬空 —— `proj:diy` / `proj:notes` / `task:t-001`。
     * 生产没踩到只是「成员早被运行时重写过」的巧合。
     */
    function seedLegacy(): {
        db: DatabaseSync;
        runtime: never;
        close: () => void;
    } {
        const db = new DatabaseSync(file);
        db.exec(`
            CREATE TABLE bots (
                id TEXT PRIMARY KEY, profile_id TEXT, domain_type TEXT NOT NULL, domain_id TEXT,
                created_at INTEGER NOT NULL, model_key TEXT, deleted_at INTEGER,
                color TEXT, instructions TEXT, reasoning_effort TEXT
            );
            CREATE TABLE bot_profiles (
                id TEXT PRIMARY KEY, type TEXT NOT NULL, model_key TEXT,
                color TEXT, instructions TEXT, reasoning_effort TEXT
            );
            CREATE TABLE room_members (entity_id TEXT NOT NULL, bot_id TEXT NOT NULL, position INTEGER NOT NULL);
        `);
        // 两个模板，各自服务一个房间
        db.prepare('INSERT INTO bot_profiles (id, type, model_key) VALUES (?,?,?)').run('p-task', 'task', 'm1');
        db.prepare('INSERT INTO bot_profiles (id, type, model_key) VALUES (?,?,?)').run('p-proj', 'project', 'm2');
        // 每个房间一个 bot（028 建的形状）
        db.prepare('INSERT INTO bots (id, profile_id, domain_type, domain_id, created_at) VALUES (?,?,?,?,?)').run(
            'bot-task-1',
            'p-task',
            'task',
            'task-1',
            10,
        );
        db.prepare('INSERT INTO bots (id, profile_id, domain_type, domain_id, created_at) VALUES (?,?,?,?,?)').run(
            'bot-proj-1',
            'p-proj',
            'project',
            'proj-1',
            20,
        );
        // 成员存的是**模板 id**（老库的真实形状）
        db.prepare('INSERT INTO room_members (entity_id, bot_id, position) VALUES (?,?,?)').run('task-1', 'p-task', 0);
        db.prepare('INSERT INTO room_members (entity_id, bot_id, position) VALUES (?,?,?)').run('proj-1', 'p-proj', 0);
        // 一条指向「已无 bot 的模板」：删掉才对，留着就是悬空
        db.prepare('INSERT INTO room_members (entity_id, bot_id, position) VALUES (?,?,?)').run('task-9', 'p-gone', 0);

        const runtime = {
            db,
            hasTable: (name: string) =>
                db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined,
            columns: (table: string) =>
                new Set(
                    (db.prepare(`pragma table_info("${table}")`).all() as Array<{ name: string }>).map((r) => r.name),
                ),
            log: () => undefined,
        } as never;
        return { db, runtime, close: () => db.close() };
    }

    it('成员从模板 id 改成该房间自己的 bot id；指向消失模板的被删掉', async () => {
        const { db, runtime, close } = seedLegacy();
        const migration = migrations.find((item) => item.id === 'drop-bot-profiles');
        expect(migration).toBeDefined();
        migration?.up(runtime);

        const rows = db.prepare('SELECT entity_id, bot_id FROM room_members ORDER BY entity_id').all() as Array<{
            entity_id: string;
            bot_id: string;
        }>;
        close();

        expect(rows).toEqual([
            { entity_id: 'proj-1', bot_id: 'bot-proj-1' },
            { entity_id: 'task-1', bot_id: 'bot-task-1' },
        ]);
    });

    it('跑完 064 后自检不再报 orphan-room-members-bot', async () => {
        const { db, runtime, close } = seedLegacy();
        migrations.find((item) => item.id === 'drop-bot-profiles')?.up(runtime);
        const orphan = db
            .prepare(
                `SELECT COUNT(*) AS n FROM room_members m
                  LEFT JOIN bots b ON b.id = m.bot_id WHERE b.id IS NULL`,
            )
            .get() as { n: number };
        close();
        expect(Number(orphan.n)).toBe(0);
    });

    it('幂等：已经是 bot id 的成员原样不动（新库跑它不该有任何改动）', async () => {
        const db = new DatabaseSync(file);
        db.exec(`
            CREATE TABLE bots (
                id TEXT PRIMARY KEY, profile_id TEXT, domain_type TEXT NOT NULL, domain_id TEXT,
                created_at INTEGER NOT NULL, model_key TEXT, deleted_at INTEGER,
                color TEXT, instructions TEXT, reasoning_effort TEXT
            );
            CREATE TABLE room_members (entity_id TEXT NOT NULL, bot_id TEXT NOT NULL, position INTEGER NOT NULL);
        `);
        db.prepare('INSERT INTO bots (id, profile_id, domain_type, domain_id, created_at) VALUES (?,?,?,?,?)').run(
            'bot-task-1',
            'p-task',
            'task',
            'task-1',
            10,
        );
        db.prepare('INSERT INTO room_members (entity_id, bot_id, position) VALUES (?,?,?)').run(
            'task-1',
            'bot-task-1',
            0,
        );
        const runtime = {
            db,
            hasTable: (name: string) =>
                db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined,
            columns: (table: string) =>
                new Set(
                    (db.prepare(`pragma table_info("${table}")`).all() as Array<{ name: string }>).map((r) => r.name),
                ),
            log: () => undefined,
        } as never;
        migrations.find((item) => item.id === 'drop-bot-profiles')?.up(runtime);
        const row = db.prepare('SELECT bot_id FROM room_members').get() as { bot_id: string };
        db.close();
        expect(row.bot_id).toBe('bot-task-1');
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
        db.prepare('INSERT INTO entities (id, type, created_at) VALUES (?,?,?)').run('chat-1', 'task', 1);
        const insert = db.prepare(
            'INSERT INTO asks (ask_id, entity_id, at, request, state, answer, reason, settled_at) VALUES (?,?,?,?,?,?,?,?)',
        );
        const request = JSON.stringify({ askId: 'x', questions: [{ id: 'q1', question: '选？', kind: 'choice' }] });
        // 三种终态 + 一条 pending
        insert.run('a-answered', 'chat-1', 100, request, 'answered', JSON.stringify({ answers: [] }), null, 250);
        insert.run('a-expired', 'chat-1', 200, request, 'expired', null, '被新提问顶掉', 350);
        insert.run('a-cancelled', 'chat-1', 300, request, 'cancelled', null, '人撤回了', 450);
        insert.run('a-pending', 'chat-1', 400, request, 'pending', null, null, null);

        const runtime = {
            db,
            transaction: (fn: () => unknown) => fn(),
            hasTable: (name: string) =>
                db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined,
            columns: (table: string) =>
                new Set(
                    (db.prepare(`pragma table_info("${table}")`).all() as Array<{ name: string }>).map((r) => r.name),
                ),
            log: () => undefined,
        } as never;
        return { db, runtime, close: () => db.close() };
    }

    it('每行产出 asked + 终态；pending 只有 asked', async () => {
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
        expect(
            rows
                .filter((row) => row.event === 'ask.cancelled')
                .map((row) => row.askId)
                .sort(),
        ).toEqual(['a-cancelled', 'a-expired']);
    });

    it('派生出的状态与表逐行一致（含 expired / cancelled 的区分）', async () => {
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

    it('幂等：已经回填过的 askId 不再重复写', async () => {
        const { db, runtime, close } = seedAsks();
        const migration = migrations.find((item) => item.id === 'asks-into-events');
        migration?.up(runtime);
        const first = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'ask.%'").get() as { n: number })
            .n;
        migration?.up(runtime);
        const second = (db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'ask.%'").get() as { n: number })
            .n;
        close();
        expect(second).toBe(first);
    });

    it('实体不存在的 ask 写不进事件（外键），跳过而不是让迁移失败', async () => {
        const { db, runtime, close } = seedAsks();
        db.prepare('INSERT INTO asks (ask_id, entity_id, at, request, state) VALUES (?,?,?,?,?)').run(
            'a-orphan',
            'chat-gone',
            500,
            JSON.stringify({ askId: 'orphan' }),
            'pending',
        );
        expect(() => migrations.find((item) => item.id === 'asks-into-events')?.up(runtime)).not.toThrow();
        close();
    });
});

describe('072：存量 deliveries 回填成事件（u234 第 2 步）', () => {
    function seed(): { db: DatabaseSync; runtime: never; close: () => void } {
        const db = new DatabaseSync(file);
        db.exec(`
            CREATE TABLE entities (id TEXT PRIMARY KEY, type TEXT NOT NULL, created_at INTEGER NOT NULL);
            CREATE TABLE events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, event TEXT NOT NULL,
                subject TEXT NOT NULL REFERENCES entities(id) ON DELETE CASCADE,
                actor TEXT, data TEXT NOT NULL
            );
            CREATE TABLE deliveries (
                entity_id TEXT NOT NULL, message_id TEXT NOT NULL, bot_id TEXT NOT NULL,
                state TEXT NOT NULL, updated_at INTEGER NOT NULL, mode TEXT, turn INTEGER,
                turn_id TEXT, text TEXT, PRIMARY KEY (entity_id, message_id, bot_id)
            );
        `);
        db.prepare('INSERT INTO entities (id, type, created_at) VALUES (?,?,?)').run('chat-1', 'task', 1);
        const insert = db.prepare(
            'INSERT INTO deliveries (entity_id, message_id, bot_id, state, updated_at, mode, turn, turn_id, text) VALUES (?,?,?,?,?,?,?,?,?)',
        );
        insert.run('chat-1', 'm1', 'chat:1', 'delivered', 100, 'human', 1, 'turn-1', '你好');
        insert.run('chat-1', 'm2', 'chat:1', 'failed', 200, 'human', 2, 'turn-2', '喂');
        insert.run('chat-1', 'm3', 'chat:1', 'pending', 300, 'system', 3, 'turn-3', null);
        const runtime = {
            db,
            transaction: (fn: () => unknown) => fn(),
            hasTable: (name: string) =>
                db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined,
            columns: (table: string) =>
                new Set(
                    (db.prepare(`pragma table_info("${table}")`).all() as Array<{ name: string }>).map((r) => r.name),
                ),
            log: () => undefined,
        } as never;
        return { db, runtime, close: () => db.close() };
    }

    it('按最终状态各落一条事件，带上 turn / mode（target 里没有的事实）', async () => {
        const { db, runtime, close } = seed();
        migrations.find((item) => item.id === 'deliveries-into-events')?.up(runtime);
        const rows = db.prepare('SELECT event, data FROM events ORDER BY seq ASC').all() as Array<{
            event: string;
            data: string;
        }>;
        close();

        expect(rows.map((row) => row.event)).toEqual(['delivery.delivered', 'delivery.failed', 'delivery.queued']);
        expect(JSON.parse(rows[0]!.data)).toMatchObject({
            messageId: 'm1',
            botId: 'chat:1',
            mode: 'human',
            turn: 1,
            turnId: 'turn-1',
        });
    });

    it('幂等：同一 (messageId, botId) 已有事件就跳过', async () => {
        const { db, runtime, close } = seed();
        const migration = migrations.find((item) => item.id === 'deliveries-into-events');
        migration?.up(runtime);
        const first = (
            db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'delivery.%'").get() as { n: number }
        ).n;
        migration?.up(runtime);
        const second = (
            db.prepare("SELECT COUNT(*) AS n FROM events WHERE event LIKE 'delivery.%'").get() as { n: number }
        ).n;
        close();
        expect(second).toBe(first);
    });

    it('实体不存在的投递跳过（外键），不让迁移失败', async () => {
        const { db, runtime, close } = seed();
        db.prepare('INSERT INTO deliveries (entity_id, message_id, bot_id, state, updated_at) VALUES (?,?,?,?,?)').run(
            'chat-gone',
            'm9',
            'chat:1',
            'delivered',
            400,
        );
        expect(() => migrations.find((item) => item.id === 'deliveries-into-events')?.up(runtime)).not.toThrow();
        close();
    });
});

function input(id: string) {
    return {
        id,
        title: id,
        projectId: TEST_PROJECT_ID,
        dir: null,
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

/** 118 的逆操作（测试专用）：把 chat_entries 摆回 (seq, entity_id, item, at) + 7 条表达式索引 */
function rollbackChatEntriesColumns(db: DatabaseSync): void {
    const cols = (db.prepare('PRAGMA table_info(chat_entries)').all() as Array<{ name: string }>).map((c) => c.name);
    if (!cols.includes('item_id')) return;
    for (const name of [
        'chat_entries_chat_seq',
        'chat_entries_chat_at',
        'chat_entries_author_seq',
        'chat_entries_chat_role',
        'chat_entries_fact_owner_seq',
        'chat_entries_interrupted',
        'chat_entries_item_id',
        // 128 / 129 后加的（建在 type / turn / search_text 上；不先删就 DROP COLUMN 不了）
        'chat_entries_chat_type_seq',
        'chat_entries_chat_turn_seq',
        'chat_entries_search_null',
    ])
        db.exec(`DROP INDEX IF EXISTS ${name}`);
    // 128 的 FTS 触发器引用 new.type / new.turn —— 不先拆掉，DROP COLUMN 会被它们卡住
    for (const name of ['chat_entries_fts_ai', 'chat_entries_fts_au', 'chat_entries_fts_ad']) {
        db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    }
    for (const col of ['item_id', 'type', 'scope', 'status', 'turn', 'turn_id', 'author_id', 'author_role']) {
        db.exec(`ALTER TABLE chat_entries DROP COLUMN ${col}`);
    }
    if (cols.includes('chat_id')) db.exec('ALTER TABLE chat_entries RENAME COLUMN chat_id TO entity_id');
    db.exec(`
        CREATE INDEX IF NOT EXISTS chat_entries_chat_seq ON chat_entries(entity_id, seq);
        CREATE INDEX IF NOT EXISTS chat_entries_chat_at ON chat_entries(entity_id, at);
        CREATE INDEX IF NOT EXISTS chat_entries_author_seq ON chat_entries(entity_id, json_extract(item, '$.author.id'), seq) WHERE json_extract(item, '$.author.id') IS NOT NULL;
        CREATE INDEX IF NOT EXISTS chat_entries_fact_owner_seq ON chat_entries(entity_id, COALESCE(json_extract(item, '$.data.botId'), json_extract(item, '$.turnId')), seq) WHERE json_extract(item, '$.author.id') IS NULL AND json_extract(item, '$.type') IN ('notice', 'error');
        CREATE INDEX IF NOT EXISTS chat_entries_chat_role ON chat_entries(entity_id, json_extract(item, '$.type'), json_extract(item, '$.author.role'), seq) WHERE json_extract(item, '$.type') = 'chat';
        CREATE INDEX IF NOT EXISTS chat_entries_interrupted ON chat_entries(entity_id, json_extract(item, '$.turnId'), json_extract(item, '$.data.botId')) WHERE json_extract(item, '$.data.kind') = 'interrupted';
        CREATE INDEX IF NOT EXISTS chat_entries_item_id ON chat_entries(json_extract(item, '$.id')) WHERE json_extract(item, '$.id') IS NOT NULL;
    `);
}

/** 122 的逆操作（测试专用）：把六张表的归属列改回 122 之前（entity_id / work_journal.bot_id） */
function rollbackChatColumnNames(db: DatabaseSync): void {
    const has = (table: string): boolean =>
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) !== undefined;
    const colsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const table of ['chat_asks', 'chat_deliveries', 'chat_read', 'agent_turns', 'work_artifacts']) {
        if (has(table) && colsOf(table).has('chat_id'))
            db.exec(`ALTER TABLE ${table} RENAME COLUMN chat_id TO entity_id`);
    }
    if (has('work_journal') && colsOf('work_journal').has('chat_id')) {
        db.exec('ALTER TABLE work_journal RENAME COLUMN chat_id TO bot_id');
    }
}

/**
 * 128 / 129 / 130 的逆操作（测试专用）：把历史检索索引摆回 128 之前
 * （删 FTS 虚表与触发器 / search_text 列 / 状态表）。不然 rollback 后重放旧迁移时，
 * 128 会因 done() 已过而跳过，新表永远没 search_text 列，自检会报错。
 */
function rollbackHistoryIndex(db: DatabaseSync): void {
    const hasTable = (name: string): boolean =>
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const colsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    for (const name of [
        'chat_entries_fts_ai',
        'chat_entries_fts_au',
        'chat_entries_fts_ad',
        'agent_session_messages_fts_ai',
        'agent_session_messages_fts_au',
        'agent_session_messages_fts_ad',
        'work_journal_fts_ai',
        'work_journal_fts_au',
        'work_journal_fts_ad',
    ]) {
        db.exec(`DROP TRIGGER IF EXISTS ${name}`);
    }
    for (const name of ['chat_entries_fts', 'agent_session_messages_fts', 'work_journal_fts']) {
        db.exec(`DROP TABLE IF EXISTS ${name}`);
    }
    for (const name of [
        'chat_entries_search_null',
        'agent_session_messages_search_null',
        'work_journal_search_null',
        'chat_entries_chat_type_seq',
        'chat_entries_chat_turn_seq',
        'agent_session_messages_bot_turn',
    ]) {
        db.exec(`DROP INDEX IF EXISTS ${name}`);
    }
    for (const table of ['chat_entries', 'agent_session_messages', 'work_journal']) {
        if (hasTable(table) && colsOf(table).has('search_text'))
            db.exec(`ALTER TABLE ${table} DROP COLUMN search_text`);
    }
    db.exec('DROP TABLE IF EXISTS history_index_state');
    db.exec('DROP TABLE IF EXISTS history_relations');
    db.exec('DROP TABLE IF EXISTS agent_history_index_state');
    db.exec('DROP TABLE IF EXISTS agent_history_relations');
}

/** 116 表名迁移的逆操作（测试专用）：把库摆回「116 之前」（老表名 + 老索引名），并抹掉 table-prefix 记账 */
function rollbackTablePrefix(db: DatabaseSync): void {
    // 147 workitem-rename 的逆操作：先把名字改回 requirement / work_requirements（下面 116/125 的逆操作才认）
    {
        const hasT = (name: string): boolean =>
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
        const colsT = (table: string): Set<string> =>
            new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
        if (hasT('work_items') && !hasT('work_requirements')) {
            db.exec('ALTER TABLE work_items RENAME TO work_requirements');
            if (colsT('work_requirements').has('workitem') && !colsT('work_requirements').has('requirement')) {
                db.exec('ALTER TABLE work_requirements RENAME COLUMN workitem TO requirement');
            }
            db.exec('DROP INDEX IF EXISTS work_items_number');
            db.exec('DROP INDEX IF EXISTS work_items_task');
            db.exec('CREATE UNIQUE INDEX IF NOT EXISTS work_requirements_number ON work_requirements(task_id, number)');
            db.exec('CREATE INDEX IF NOT EXISTS work_requirements_task ON work_requirements(task_id, seq)');
        }
        if (hasT('work_batches') && colsT('work_batches').has('work_items') && !colsT('work_batches').has('requirements')) {
            db.exec('ALTER TABLE work_batches RENAME COLUMN work_items TO requirements');
        }
        if (hasT('work_artifacts') && colsT('work_artifacts').has('workitem_id') && !colsT('work_artifacts').has('requirement_id')) {
            db.exec('ALTER TABLE work_artifacts RENAME COLUMN workitem_id TO requirement_id');
            db.exec('DROP INDEX IF EXISTS work_artifacts_workitem');
            db.exec('CREATE INDEX IF NOT EXISTS work_artifacts_requirement ON work_artifacts(chat_id, requirement_id)');
        }
        if (hasT('work_journal') && colsT('work_journal').has('workitem_id') && !colsT('work_journal').has('requirement')) {
            db.exec('ALTER TABLE work_journal RENAME COLUMN workitem_id TO requirement');
        }
        if (hasT('work_delegations') && colsT('work_delegations').has('parent_workitem_id') && !colsT('work_delegations').has('parent_requirement_id')) {
            db.exec('ALTER TABLE work_delegations RENAME COLUMN parent_workitem_id TO parent_requirement_id');
        }
        if (hasT('work_counters')) {
            db.prepare("UPDATE work_counters SET scope = 'requirement:' || substr(scope, 10) WHERE scope LIKE 'workitem:%'").run();
            db.prepare("UPDATE work_counters SET scope = 'requirementnum:' || substr(scope, 13) WHERE scope LIKE 'workitemnum:%'").run();
        }
    }
    const tables: Array<[string, string]> = [
        ['tasks', 'work_tasks'],
        ['projects', 'work_projects'],
        ['task_units', 'work_requirements'],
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
    const indexes: Array<[string, string]> = [
        ['artifacts_unit', 'work_artifacts_requirement'],
        ['asks_entity', 'chat_asks_chat'],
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
        ['journal_bot_id', 'work_journal_chat'],
        ['task_batches_one_active', 'work_batches_one_active'],
        ['task_batches_task', 'work_batches_task'],
        ['task_units_number', 'work_requirements_number'],
        ['task_units_task', 'work_requirements_task'],
        ['tasks_project', 'work_tasks_project'],
        ['turns_entity', 'agent_turns_chat'],
        ['turns_open_one', 'agent_turns_open_one'],
    ];
    const has = (name: string): boolean =>
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const colsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    db.prepare(
        "DELETE FROM migration_history WHERE id IN ('table-prefix', 'chat-entries-columns', 'chat-column-naming', 'index-and-context-usage', 'requirement-rename', 'history-index', 'history-backfill-index', 'history-backfill-cleanup', 'agent-history-rename', 'drop-requirements-legacy', 'workitem-rename')",
    ).run();
    // 125 requirement-rename 的逆操作：列/留档表/游标先改回 unit 名
    if (has('work_artifacts') && colsOf('work_artifacts').has('requirement_id')) {
        db.exec('ALTER TABLE work_artifacts RENAME COLUMN requirement_id TO unit_id');
    }
    if (has('work_journal') && colsOf('work_journal').has('requirement')) {
        db.exec('ALTER TABLE work_journal RENAME COLUMN requirement TO unit');
    }
    if (has('task_requirements_legacy') && !has('task_units_legacy')) {
        db.exec('ALTER TABLE task_requirements_legacy RENAME TO task_units_legacy');
    }
    if (has('work_counters')) {
        db.prepare(
            "UPDATE work_counters SET scope = 'unit:' || substr(scope, 13) WHERE scope LIKE 'requirement:%'",
        ).run();
        db.prepare(
            "UPDATE work_counters SET scope = 'unitnum:' || substr(scope, 16) WHERE scope LIKE 'requirementnum:%'",
        ).run();
    }
    rollbackChatEntriesColumns(db);
    rollbackChatColumnNames(db);
    rollbackHistoryIndex(db);
    if (has('agent_session_state')) {
        const cols = new Set(
            (db.prepare('PRAGMA table_info(agent_session_state)').all() as Array<{ name: string }>).map((c) => c.name),
        );
        if (cols.has('context_usage') && !cols.has('last_usage')) {
            db.exec('ALTER TABLE agent_session_state RENAME COLUMN context_usage TO last_usage');
        }
    }
    for (const [oldName, newName] of tables) {
        if (has(newName) && !has(oldName)) db.exec(`ALTER TABLE ${newName} RENAME TO ${oldName}`);
    }
    for (const [oldIdx, newIdx] of indexes) {
        const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(newIdx) as
            | { sql?: string }
            | undefined;
        if (row?.sql === undefined) continue;
        db.exec(`DROP INDEX "${newIdx}"`);
        db.exec(row.sql.replace(new RegExp(`(?<![A-Za-z0-9_])${newIdx}(?![A-Za-z0-9_])`), oldIdx));
    }
}

describe('启动闸门只认版本表（2026-11-27 病根回归）', () => {
    // 病根：闸门曾用 migrationPlan().some(!done) 判「有待迁移」——
    // done() 是**数据体检**（「这张表还在吗」「还有占位值吗」），数据一变就可能变回 false，
    // 于是已迁完的库每次启动都落回迁移页，而点「开始迁移」又被 run() 跳过（已记账不重跑）→ 真卡死。
    // 现在的契约：版本表说「跑过没有」，done() 只说「数据长得像不像」。
    it('已记账的迁移即使 done() 为 false，也不算待迁移', async () => {
        const first = openTestStore(file);
        first.db.close();

        // 造一条「已记账、但数据体检不过」的状态：把 bots 改名，
        // 003-create-tables 的 done() 就会认为「表不在」→ 旧闸门判 pending。
        const raw = new DatabaseSync(file);
        raw.exec('ALTER TABLE agent_bots RENAME TO bots_moved');
        const recorded = new Set(
            (raw.prepare('SELECT id FROM migration_history').all() as Array<{ id: string }>).map((row) => row.id),
        );
        const plan = migrationPlan(raw, { only: 'all', withDone: true });
        const notDone = plan.filter((item) => !item.done).map((item) => item.step);
        expect(notDone.length).toBeGreaterThan(0);
        // 版本表全在 → 不该拦启动
        expect(missingMigrations(raw)).toEqual([]);
        expect(plan.every((item) => item.recorded === recorded.has(item.step))).toBe(true);
        raw.close();
    });

    it('库里多出来的记账（跑过别的分支）算 unknown，不算 applied、也不拦启动', async () => {
        const first = openTestStore(file);
        first.db.close();

        const raw = new DatabaseSync(file);
        raw.prepare('INSERT INTO migration_history (id, title, applied_at, baseline) VALUES (?,?,?,0)').run(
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
    it('记账时写入当前文件指纹；库里的指纹被改过 → drift 报出来', async () => {
        const store = openTestStore(file);
        try {
            const row = store.db.prepare("SELECT checksum FROM migration_history WHERE id = 'create-tables'").get() as {
                checksum: string | null;
            };
            expect(row.checksum).toMatch(/^[0-9a-f]{16}$/);
            expect(checksumDrift(store.db)).toEqual([]);

            // 模拟「文件跑过之后被改了」：库里的指纹与当前代码对不上
            store.db
                .prepare("UPDATE migration_history SET checksum = 'deadbeefdeadbeef' WHERE id = 'create-tables'")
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
    it('新库（旧工作流表已删）上把全部 done() 调一遍，一条都不许抛', async () => {
        const store = openStore(file);
        try {
            const gone = (
                store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
                    name: string;
                }>
            ).map((row) => row.name);
            // 前提成立：051 真的把旧表删了（删不掉就说明这条回归测的是空气）
            expect(gone).not.toContain('workflow_templates');
            expect(gone).not.toContain('workflow_runs');
            expect(gone).not.toContain('step_runs');

            // 不抛就是通过；顺带确认没有「因为查不到表就把自己算成待迁移」
            expect(() => migrationPlan(store.db, { only: 'all', withDone: true })).not.toThrow();
            expect(missingMigrations(store.db)).toEqual([]);
        } finally {
            store.db.close();
        }
    });
});

describe('116 table-prefix：表名按模块组前缀改名（2026-12-16）', () => {
    it('18 张表改成新名、旧名不留；具名索引跟着改名；记账表叫 migration_history', async () => {
        const store = openStore(file);
        try {
            const names = tableNames(store);
            const NEW_TABLES = [
                'work_tasks',
                'work_projects',
                'work_items',
                'work_batches',
                'work_artifacts',
                'work_counters',
                'work_links',
                'work_journal',
                'chat_entries',
                'chat_deliveries',
                'chat_read',
                'chat_drafts',
                'chat_asks',
                'agent_bots',
                'agent_turns',
                'agent_session_messages',
                'agent_session_state',
                'migration_history',
            ];
            const OLD_TABLES = [
                'tasks',
                'projects',
                'task_units',
                'task_batches',
                'artifacts',
                'counters',
                'entity_links',
                'journal',
                'entity_items',
                'deliveries',
                'entity_read',
                'drafts',
                'asks',
                'bots',
                'turns',
                'bot_messages',
                'bot_session_state',
                'schema_migrations',
            ];
            for (const name of NEW_TABLES) expect(names).toContain(name);
            for (const name of OLD_TABLES) expect(names).not.toContain(name);
            const indexes = new Set(
                (
                    store.db
                        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
                        .all() as Array<{ name: string }>
                ).map((row) => row.name),
            );
            expect(indexes.has('chat_entries_chat_role')).toBe(true);
            expect(indexes.has('items_chat_role')).toBe(false);
            expect(indexes.has('agent_bots_domain')).toBe(true);
            expect(indexes.has('turns_open_one')).toBe(false);
            const record = store.db
                .prepare("SELECT COUNT(*) AS n FROM migration_history WHERE id = 'table-prefix'")
                .get() as { n: number };
            expect(Number(record.n)).toBe(1);
            // 外键引用也跟表名一起改了（tasks.project_id → work_projects）
            const fk = store.db.prepare('PRAGMA foreign_key_list(work_tasks)').all() as Array<{ table: string }>;
            expect(fk.some((row) => row.table === 'work_projects')).toBe(true);
        } finally {
            store.db.close();
        }
    });
});

const migration081 = migrations.find((item) => item.id === 'bot-id-refs');

/** 跑迁移只能给的最小能力面（只 081 用得到 db / hasTable / columns / transaction / log） */
function runtimeOf(store: Store) {
    const noop = (): void => undefined;
    return {
        db: store.db,
        transaction: <T>(fn: () => T): T => fn(),
        hasTable: (name: string): boolean =>
            store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(name) !==
            undefined,
        columns: (table: string): Set<string> =>
            new Set(
                (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
                    (row) => row.name,
                ),
            ),
        renameToBackup: noop,
        createSchema: noop,
        legacyRooms: noop,
        foldBots: noop,
        legacyJournal: noop,
        offloadToolOutputs: () => ({ offloaded: 0, bytesMoved: 0, failed: 0 }),
        sessionStorage: {
            collapseRoomKey: () => ({ renamed: 0, dropped: 0 }),
            renameBotKeyInRoom: () => ({ renamed: 0, dropped: 0 }),
            legacyCount: () => ({ rows: 0, files: 0 }),
            migrate: () => ({ migrated: 0, skipped: 0, dropped: false }),
            verify: () => ({ ok: '', problems: [] }),
        },
        log: noop,
    } as never;
}

/**
 * 迁移 101（u271）删掉 `events` 表之后，要「重放某条老迁移」的用例得自己把表建回来
 * —— `createSchema()` 的建表语句只在库首次创建时跑，这时表已经不在了。
 * 列的集合与 094 / 095 用到的老 schema 一致（没有外键：`entities` 已被 093 删掉）。
 */
function restoreLegacyEvents(db: DatabaseSync): void {
    db.exec(`
        CREATE TABLE events (
            seq      INTEGER PRIMARY KEY AUTOINCREMENT,
            at       INTEGER NOT NULL,
            event    TEXT NOT NULL,
            subject  TEXT NOT NULL,
            actor    TEXT,
            data     TEXT NOT NULL,
            room_seq INTEGER NOT NULL DEFAULT 0
        );
    `);
}

describe('094 房间日志搬进 journal 表（u252）', () => {
    it('journal 与历史 *.journal 都搬过来（顺序照搬），事件行清空', async () => {
        const first = openTestStore(file);
        restoreLegacyEvents(first.db);
        const insert = first.db.prepare('INSERT INTO events (at, event, subject, data, room_seq) VALUES (?,?,?,?,?)');
        // 老名字（087 之前的三种）与新名字各一条：都要搬
        insert.run(
            1_000,
            'task.journal',
            'task:x',
            JSON.stringify({ kind: 'decision', text: '老名字', unit: 'u1' }),
            1,
        );
        insert.run(2_000, 'journal', 'task:x', JSON.stringify({ kind: 'pitfall', text: '新名字' }), 2);
        insert.run(3_000, 'custom.event', 'task:x', JSON.stringify({ hello: 1 }), 3);
        // 把这条迁移的记账抹掉，重开库让它再跑一遍。
        // 表要一起丢掉：100（列改名）已经跑过，留着新列名的表 094 的 `CREATE TABLE IF NOT EXISTS`
        // 就变成空操作、后面的 INSERT 会撞列名 —— 这也是「100 之后的库不会再重放 094」的事实。
        rollbackTablePrefix(first.db);
        first.db.exec('DROP TABLE IF EXISTS journal');
        first.db.prepare("DELETE FROM schema_migrations WHERE id IN ('journal-table','bot-column')").run();
        first.db.close();

        const second = openTestStore(file);
        try {
            const rows = second.db
                .prepare('SELECT chat_id, at, kind, text, workitem_id FROM work_journal ORDER BY seq ASC')
                .all();
            expect(rows).toEqual([
                { chat_id: 'task:x', at: 1_000, kind: 'decision', text: '老名字', workitem_id: 'u1' },
                { chat_id: 'task:x', at: 2_000, kind: 'pitfall', text: '新名字', workitem_id: null },
            ]);
            // 搬完事件行就没了（一份真源）；别的 kind 一根手指都不碰
            const left = second.db
                .prepare("SELECT event FROM events WHERE subject = 'task:x' ORDER BY seq ASC")
                .all() as Array<{ event: string }>;
            expect(left.map((row) => row.event)).toEqual(['custom.event']);
        } finally {
            second.db.close();
        }
    });
});

describe('095 账本档案搬进 unit_events 表（u253）', () => {
    it('task.unit.* 搬过来（顺序照搬），事件行清空；别的 kind 不动', async () => {
        const first = openTestStore(file);
        restoreLegacyEvents(first.db);
        const insert = first.db.prepare('INSERT INTO events (at, event, subject, data, room_seq) VALUES (?,?,?,?,?)');
        insert.run(1_000, 'task.unit.added', 'task:t', JSON.stringify({ unit: 'u1', title: '第一件' }), 1);
        insert.run(2_000, 'task.unit.dropped', 'task:t', JSON.stringify({ unit: 'u1', reason: '不要了' }), 2);
        insert.run(3_000, 'custom.event', 'task:t', JSON.stringify({ hello: 1 }), 3);
        first.db.prepare("DELETE FROM migration_history WHERE id = 'unit-events-table'").run();
        first.db.close();

        const second = openTestStore(file);
        try {
            const rows = second.db
                .prepare('SELECT task_id, at, event, data FROM unit_events ORDER BY seq ASC')
                .all() as Array<{ task_id: string; at: number; event: string; data: string }>;
            expect(rows.map((row) => [row.task_id, row.at, row.event, JSON.parse(row.data)])).toEqual([
                ['task:t', 1_000, 'task.unit.added', { unit: 'u1', title: '第一件' }],
                ['task:t', 2_000, 'task.unit.dropped', { unit: 'u1', reason: '不要了' }],
            ]);
            const left = second.db
                .prepare("SELECT event FROM events WHERE subject = 'task:t' ORDER BY seq ASC")
                .all() as Array<{ event: string }>;
            expect(left.map((row) => row.event)).toEqual(['custom.event']);
        } finally {
            second.db.close();
        }
    });
});

describe('096 删掉留档表 room_entries_v0（u259）', () => {
    it('表被删掉，entity_items 一行不动', async () => {
        const first = openTestStore(file);
        // 造一张「085 留档」表（老形状：只要名字对，096 就是按名字删）
        first.db.exec('CREATE TABLE room_entries_v0 (seq INTEGER PRIMARY KEY, entity_id TEXT, entry TEXT)');
        first.db.prepare('INSERT INTO room_entries_v0 (entity_id, entry) VALUES (?,?)').run('r', '{}');
        const itemsBefore = (first.db.prepare('SELECT COUNT(*) AS n FROM chat_entries').get() as { n: number }).n;
        first.db.prepare("DELETE FROM migration_history WHERE id = 'drop-room-entries-v0'").run();
        first.db.close();

        const second = openTestStore(file);
        try {
            const gone = second.db
                .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='room_entries_v0'")
                .get();
            expect(gone).toBeUndefined();
            const itemsAfter = (second.db.prepare('SELECT COUNT(*) AS n FROM chat_entries').get() as { n: number }).n;
            expect(itemsAfter).toBe(itemsBefore);
        } finally {
            second.db.close();
        }
    });
});

describe('081 只按 rowid 改写（房间号不唯一，不能拿 seq 当键）', () => {
    /*
     * 2026-12-10 实测（生产副本）：第一版按 `seq` 更新 `room_entries`，而 `seq` 是**每个房间
     * 各自从 1 数**的 —— 一次 UPDATE 把所有房间同号的行都覆盖成了邻居房间的内容（5224 行）。
     * 这条钉住：两个房间都有 seq=1 的条目、内容各不相同，迁移后各自保留自己的正文，
     * 只有 bot id 被换成新 id。
     */
    it('两个房间同 seq 的条目互不覆盖', async () => {
        const store = openStore(file);
        rollbackTablePrefix(store.db);
        try {
            const botId = 'task-keep-me';
            // 身份表 2026-12-11（u249）删了：直接落三行域行（房间 = 项目，bot = 任务）
            store.db.prepare('INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?,?,1)').run('chat:a', 'a');
            store.db.prepare('INSERT OR IGNORE INTO projects (id, name, created_at) VALUES (?,?,1)').run('chat:b', 'b');
            store.db
                .prepare('INSERT OR IGNORE INTO tasks (id, number, title, project_id, created_at) VALUES (?,?,?,?,1)')
                .run(botId, 9_001, botId, 'chat:a');
            store.db.prepare('INSERT INTO bots (id, type) VALUES (?,?)').run(botId, 'task');
            // 老库形状（085 之后新库里没这张表了；081 的教训仍然要钉）
            store.db.exec(`
                CREATE TABLE IF NOT EXISTS room_entries (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    entity_id TEXT NOT NULL,
                    seq INTEGER NOT NULL,
                    at INTEGER NOT NULL,
                    entry TEXT NOT NULL
                );
            `);
            const insert = store.db.prepare('INSERT INTO room_entries (entity_id, seq, at, entry) VALUES (?,?,?,?)');
            insert.run('chat:a', 1, 1, JSON.stringify({ kind: 'conclusion', botId: `bot-${botId}`, text: 'A 的结论' }));
            insert.run('chat:b', 1, 2, JSON.stringify({ kind: 'conclusion', botId: `bot-${botId}`, text: 'B 的结论' }));

            // 直接跑 081 的 up()：迁移已经记录过，不会再自动跑一次
            migration081!.up(runtimeOf(store));

            const rows = store.db
                .prepare('SELECT entity_id, entry FROM room_entries ORDER BY entity_id')
                .all() as Array<{ entity_id: string; entry: string }>;
            const byChat = new Map(
                rows.map((row) => [row.entity_id, JSON.parse(row.entry) as { botId?: string; text?: string }]),
            );
            expect(byChat.get('chat:a')).toMatchObject({ botId: 'task-keep-me', text: 'A 的结论' });
            expect(byChat.get('chat:b')).toMatchObject({ botId: 'task-keep-me', text: 'B 的结论' });
        } finally {
            store.db.close();
        }
    });
});

const migration086 = migrations.find((item) => item.id === 'drop-inbox');

describe('086 删 inbox（actor 时代的投递队列）', () => {
    /*
     * 这张表是 actor 时代的遗留：代码里 0 处引用、`createSchema` 也不建它，只剩老库里有。
     * 判据只有一条：跑完迁移后表不在；本来就没有的库（新库）也不该报错。
     */
    it('老库里有 inbox：跑完就没了', async () => {
        const store = openStore(file);
        try {
            store.db.exec(`CREATE TABLE IF NOT EXISTS inbox (id TEXT PRIMARY KEY, actor TEXT NOT NULL)`);
            store.db.prepare('INSERT INTO inbox (id, actor) VALUES (?,?)').run('m1', 'chat:1');
            expect(migration086!.done(runtimeOf(store))).toBe(false);

            migration086!.up(runtimeOf(store));

            const exists = store.db
                .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='inbox'")
                .get();
            expect(exists).toBeUndefined();
            expect(migration086!.done(runtimeOf(store))).toBe(true);
        } finally {
            store.db.close();
        }
    });

    it('新库本来就没有 inbox：空操作、不报错', async () => {
        const store = openStore(file);
        try {
            expect(migration086!.done(runtimeOf(store))).toBe(true);
            expect(() => migration086!.up(runtimeOf(store))).not.toThrow();
        } finally {
            store.db.close();
        }
    });
});

const migration088 = migrations.find((item) => item.id === 'drop-bot-room-cursors');

describe('088 删 bot_room_cursors（旧的 bot 读水位表）', () => {
    /*
     * 这张表只被两个迁移引用（035 建表 / 081 换 bot id），运行时代码一次都不读它 ——
     * 水位真源是会话 `logSeqs`（bot）与 `entity_read`（人）。
     */
    it('老库里有表：跑完就没了', async () => {
        const store = openStore(file);
        try {
            store.db.exec(
                'CREATE TABLE IF NOT EXISTS bot_room_cursors (bot_id TEXT NOT NULL, room_id TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL, PRIMARY KEY (bot_id, room_id))',
            );
            store.db
                .prepare('INSERT INTO bot_room_cursors (bot_id, room_id, last_seq, updated_at) VALUES (?,?,?,?)')
                .run('proj:diy', 'proj:diy', 37203, 1);
            expect(migration088!.done(runtimeOf(store))).toBe(false);

            migration088!.up(runtimeOf(store));

            const exists = store.db
                .prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='bot_room_cursors'")
                .get();
            expect(exists).toBeUndefined();
            expect(migration088!.done(runtimeOf(store))).toBe(true);
        } finally {
            store.db.close();
        }
    });

    it('新库本来就没有：空操作、不报错', async () => {
        const store = openStore(file);
        try {
            expect(migration088!.done(runtimeOf(store))).toBe(true);
            expect(() => migration088!.up(runtimeOf(store))).not.toThrow();
        } finally {
            store.db.close();
        }
    });
});

describe('102 清掉 entity_items 里挂在不存在的房上的行（u272）', () => {
    it('孤儿行删掉；房还在的行原样不动', async () => {
        const first = openTestStore(file);
        rollbackTablePrefix(first.db);
        const insert = first.db.prepare('INSERT INTO entity_items (entity_id, item, at) VALUES (?,?,?)');
        const item = JSON.stringify({ kind: 'chat', at: 1, data: {} });
        insert.run(TEST_PROJECT_ID, item, 1); // 合法的房（项目还在）
        insert.run('task-gone', item, 2); // 已删的任务
        insert.run('fl-gone', item, 3); // 已删的 run
        // 抹掉 102 的记账，重开库让它再跑一遍
        first.db.prepare("DELETE FROM schema_migrations WHERE id = 'drop-orphan-items'").run();
        first.db.close();

        const second = openTestStore(file);
        try {
            const ids = (
                second.db.prepare('SELECT chat_id FROM chat_entries ORDER BY seq ASC').all() as Array<{
                    chat_id: string;
                }>
            ).map((row) => row.chat_id);
            expect(ids).toEqual([TEST_PROJECT_ID]);
            // 判据与迁移自检同一条 SQL：跑完 entities 不再有认不出归属的行
            const orphans = second.db
                .prepare(
                    `SELECT COUNT(*) AS n FROM chat_entries i
                      WHERE NOT EXISTS (SELECT 1 FROM work_tasks t WHERE t.id = i.chat_id)
                        AND NOT EXISTS (SELECT 1 FROM work_projects p WHERE p.id = i.chat_id)`,
                )
                .get() as { n: number };
            expect(orphans.n).toBe(0);
        } finally {
            second.db.close();
        }
    });
});

describe('114-bot-id-decouple：bots.id 与领域 id 脱钩（#11）', () => {
    /*
     * 用户 2026-12-16 定的三条：裸 UUIDv7 / 全量重写历史引用 / bot-global 与软删孤儿也换新 id。
     * 这里把库摆回 114 之前（去掉 domain_id 列、抹掉记账），种一批「旧形态」数据，重开库让它跑。
     */
    it('bots 换 UUIDv7 + domain_id 指回旧 id；活状态列 / items 结构化字段 / 正文不动', async () => {
        const first = openStore(file);
        first.saveProject({ id: 'proj:p1', name: 'p1', dir: null, createdAt: 1 });
        first.saveTask({
            id: 'task:t1',
            title: 't1',
            projectId: 'proj:p1',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
            createdAt: 2,
            updatedAt: 2,
        } as never);
        first.setDelivery({ chatId: 'task:t1', messageId: 'm1', botId: 'task:t1', state: 'pending' });
        first.openTurn('task:t1', { botId: 'task:t1', turn: 1, turnId: 'turn-1', at: 10 });
        first.appendBotMessages('task:t1', 'out', [{ message: { role: 'assistant', content: 'x' } }]);

        // 摆回 114 之前：老表名（116 逆操作）+ 没有 domain_id 列 / bots_domain 索引 / 版本表里没有这条
        rollbackTablePrefix(first.db);
        first.db.exec('DROP INDEX IF EXISTS bots_domain');
        first.db.exec('ALTER TABLE bots DROP COLUMN domain_id');
        first.db.prepare("DELETE FROM schema_migrations WHERE id = 'bot-id-decouple'").run();

        // 旧形态：bots.id = 领域 id；外加 global 与一条软删孤儿
        const orphanOld = '01a22f63-9be8-7d20-901c-242800a7b922';
        const insertBot = first.db.prepare(
            'INSERT INTO bots (id, type, color, instructions, deleted_at) VALUES (?,?,?,?,?)',
        );
        insertBot.run('task:t1', 'task', '#111', '任务视角', null);
        insertBot.run('proj:p1', 'project', '#222', '项目视角', null);
        insertBot.run('bot-global', 'global', '#333', '全局', null);
        insertBot.run(orphanOld, 'task', '#444', '孤儿', 1);

        const item = (id: string, extra: Record<string, unknown>): string =>
            JSON.stringify({ id, type: 'chat', at: 1, data: { text: `正文里提到 task:t1 不动` }, ...extra });
        const insertItem = first.db.prepare('INSERT INTO entity_items (entity_id, item, at) VALUES (?,?,?)');
        insertItem.run(
            'task:t1',
            item('a1', { author: { id: 'task:t1', name: 'diy', color: '#111', role: 'bot' } }),
            1,
        ); // author.id 要换
        insertItem.run(
            'task:t1',
            item('a2', { author: { id: 'human:我', name: '我', color: '#999', role: 'human' } }),
            2,
        ); // 人的不动
        insertItem.run('task:t1', item('a3', { source: { kind: 'bot', botId: 'task:t1' } }), 3); // source.botId 要换
        insertItem.run('task:t1', item('a4', { target: { how: 'explicit', members: ['task:t1', 'bot-global'] } }), 4); // members 要换
        insertItem.run(
            'task:t1',
            JSON.stringify({
                id: 'a5',
                type: 'notice',
                at: 5,
                data: { kind: 'interrupted', text: 'x', botId: 'task:t1' },
            }),
            5,
        ); // data.botId 要换
        insertItem.run('task:t1', item('a6', { origin: { chatId: 'proj:p1', botId: 'proj:p1' } }), 6); // origin.botId 要换
        insertItem.run(
            'task:t1',
            item('a7', { author: { id: 'bot-mwh80b5n', name: '旧式', color: '#555', role: 'bot' } }),
            7,
        ); // 换不掉的孤儿原样

        first.db
            .prepare('INSERT INTO bot_messages (bot_id, at, kind, from_bot_id, message) VALUES (?,?,?,?,?)')
            .run('proj:p1', 11, 'note', 'bot-global', '{}');

        const oldLines = (first.db.prepare('SELECT id FROM bots ORDER BY id').all() as Array<{ id: string }>).map(
            (row) => row.id,
        );
        first.db.close();

        const store = openTestStore(file);
        try {
            const bots = store.db
                .prepare('SELECT id, type, domain_id, deleted_at FROM agent_bots ORDER BY type, domain_id')
                .all() as Array<{
                id: string;
                type: string;
                domain_id: string | null;
                deleted_at: number | null;
            }>;
            expect(bots).toHaveLength(4);
            const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
            // 全部换新 id（含 bot-global 与软删孤儿）
            for (const bot of bots) {
                expect(uuid.test(bot.id)).toBe(true);
                expect(oldLines).not.toContain(bot.id);
            }
            const byDomain = (domain: string): string => bots.find((bot) => bot.domain_id === domain)?.id ?? '';
            const taskBot = byDomain('task:t1');
            const projBot = byDomain('proj:p1');
            const globalBot = bots.find((bot) => bot.type === 'global')?.id ?? '';
            expect(taskBot).not.toBe('');
            expect(projBot).not.toBe('');
            // global 没有领域；软删孤儿保留旧 id 作 domain_id（历史归属）
            expect(bots.find((bot) => bot.type === 'global')?.domain_id).toBeNull();
            expect(byDomain('01a22f63-9be8-7d20-901c-242800a7b922')).not.toBe('');

            // 活状态列换成新 bot id
            expect(store.db.prepare('SELECT bot_id FROM chat_deliveries').all()).toEqual([{ bot_id: taskBot }]);
            expect(store.db.prepare('SELECT bot_id FROM agent_turns').all()).toEqual([{ bot_id: taskBot }]);
            expect(store.botMessagesOf(taskBot, Number.MAX_SAFE_INTEGER)).toHaveLength(1);
            expect(
                store.db
                    .prepare('SELECT bot_id, from_bot_id FROM agent_session_messages WHERE from_bot_id = ?')
                    .get(globalBot),
            ).toEqual({
                bot_id: projBot,
                from_bot_id: globalBot,
            });

            // items：结构化字段全换；正文里的 task:t1 原样；换不掉的旧式孤儿原样
            const items = new Map(
                (store.db.prepare('SELECT item FROM chat_entries').all() as Array<{ item: string }>).map((row) => [
                    (JSON.parse(row.item) as { id: string }).id,
                    JSON.parse(row.item) as Record<string, any>,
                ]),
            );
            expect(items.get('a1')?.author.id).toBe(taskBot);
            expect(items.get('a1')?.data.text).toContain('task:t1');
            expect(items.get('a2')?.author.id).toBe('human:我');
            expect(items.get('a3')?.source.botId).toBe(taskBot);
            expect(items.get('a4')?.target.members).toEqual([taskBot, globalBot]);
            expect(items.get('a5')?.data.botId).toBe(taskBot);
            expect(items.get('a6')?.origin.botId).toBe(projBot);
            expect(items.get('a7')?.author.id).toBe('bot-mwh80b5n');

            // 自检：bots_domain 唯一索引在；done() 认作已完成
            const index = store.db
                .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='agent_bots_domain'")
                .get();
            expect(index).toBeDefined();
            expect(missingMigrations(store.db)).toEqual([]);
        } finally {
            store.db.close();
        }
    });
});

describe('115-target-recipients：Item.target.members → recipients（2026-12-16）', () => {
    it('旧键改名、数组原样；两键都在以 recipients 为准；正文不动；再开不重做', async () => {
        const first = openTestStore(file);
        // 摆回 115 之前：老表名（116 逆操作）+ 抹掉记账，种两条带旧键的 item
        rollbackTablePrefix(first.db);
        first.db.prepare("DELETE FROM schema_migrations WHERE id = 'target-recipients'").run();
        const insert = first.db.prepare('INSERT INTO entity_items (entity_id, item, at) VALUES (?,?,?)');
        const chatItem = (id: string, target: Record<string, unknown>): string =>
            JSON.stringify({ id, type: 'chat', at: 1, data: { text: '正文里写 target.members 不动' }, target });
        insert.run(TEST_PROJECT_ID, chatItem('m1', { how: 'mention', text: '@diy', members: ['bot-a', 'bot-b'] }), 1);
        insert.run(TEST_PROJECT_ID, chatItem('m2', { how: 'explicit', recipients: ['new'], members: ['old'] }), 2);
        first.db.close();

        const store = openTestStore(file);
        try {
            const rows = store.db.prepare('SELECT item FROM chat_entries ORDER BY seq').all() as Array<{
                item: string;
            }>;
            const items = rows.map((row) => JSON.parse(row.item) as Record<string, any>);
            expect(items[0]?.target).toEqual({ how: 'mention', text: '@diy', recipients: ['bot-a', 'bot-b'] });
            expect(items[0]?.target).not.toHaveProperty('members');
            expect(items[1]?.target).toEqual({ how: 'explicit', recipients: ['new'] });
            expect(items[0]?.data.text).toContain('target.members');
            // 读端兼容：老数据（不跑迁移也）走 eventTargetOf 拿得到 recipients
            expect(eventTargetOf(items[0] as never).recipients).toEqual(['bot-a', 'bot-b']);
            // 再开不重做（done() 已为 true）
            const migration115 = migrations.find((item) => item.id === 'target-recipients');
            expect(migration115?.done(runtimeOf(store))).toBe(true);
        } finally {
            store.db.close();
        }
    });
});

describe('131 agent-history-rename / 132 drop-requirements-legacy（批 15 u42/u43）', () => {
    it('新库：历史检索表与索引是 agent_history_*、旧名不在；留档表 task_requirements_legacy 已删', async () => {
        const store = openTestStore(file);
        try {
            const names = tableNames(store);
            expect(names).toContain('agent_history_relations');
            expect(names).toContain('agent_history_index_state');
            expect(names).not.toContain('history_relations');
            expect(names).not.toContain('history_index_state');
            expect(names).not.toContain('task_requirements_legacy');
            expect(names).not.toContain('task_units_legacy');
            const indexes = new Set(
                (
                    store.db
                        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
                        .all() as Array<{ name: string }>
                ).map((row) => row.name),
            );
            expect(indexes.has('agent_history_relations_from')).toBe(true);
            expect(indexes.has('agent_history_relations_to')).toBe(true);
            expect(indexes.has('history_relations_from')).toBe(false);
            expect(indexes.has('history_relations_to')).toBe(false);
        } finally {
            store.db.close();
        }
    });

    it('老库重放：带数据改名（关系行保留）、旧索引名换新；留档表 DROP 掉', async () => {
        const first = openTestStore(file);
        try {
            // 种一条关系行（改名后要还在）
            first.db
                .prepare(
                    "INSERT INTO agent_history_relations (from_ref, relation, to_ref, created_at) VALUES ('a','supersedes','b',1)",
                )
                .run();
            // 摆回 131/132 之前：表改回旧名 + 索引换回旧名 + 留档表回来 + 抹掉这两条记账
            first.db.exec('ALTER TABLE agent_history_relations RENAME TO history_relations');
            first.db.exec('ALTER TABLE agent_history_index_state RENAME TO history_index_state');
            for (const [from, to] of [
                ['agent_history_relations_from', 'history_relations_from'],
                ['agent_history_relations_to', 'history_relations_to'],
            ] as Array<[string, string]>) {
                const row = first.db
                    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?")
                    .get(from) as { sql?: string } | undefined;
                if (row?.sql === undefined) continue;
                first.db.exec(`DROP INDEX "${from}"`);
                first.db.exec(row.sql.replace(from, to));
            }
            first.db.exec('CREATE TABLE task_requirements_legacy (id TEXT PRIMARY KEY, plan TEXT)');
            first.db.prepare('INSERT INTO task_requirements_legacy (id, plan) VALUES (?,?)').run('u-old', '老做法');
            first.db
                .prepare(
                    "DELETE FROM migration_history WHERE id IN ('agent-history-rename','drop-requirements-legacy')",
                )
                .run();
        } finally {
            first.db.close();
        }

        const store = openTestStore(file);
        try {
            const names = tableNames(store);
            expect(names).toContain('agent_history_relations');
            expect(names).toContain('agent_history_index_state');
            expect(names).not.toContain('history_relations');
            expect(names).not.toContain('history_index_state');
            expect(names).not.toContain('task_requirements_legacy');
            const row = store.db
                .prepare("SELECT from_ref, relation, to_ref FROM agent_history_relations WHERE relation = 'supersedes'")
                .get() as { from_ref: string; relation: string; to_ref: string } | undefined;
            expect(row).toEqual({ from_ref: 'a', relation: 'supersedes', to_ref: 'b' });
            const indexes = new Set(
                (
                    store.db
                        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
                        .all() as Array<{ name: string }>
                ).map((item) => item.name),
            );
            expect(indexes.has('agent_history_relations_from')).toBe(true);
            expect(indexes.has('history_relations_from')).toBe(false);
            // 再开不重做
            for (const id of ['agent-history-rename', 'drop-requirements-legacy']) {
                expect(migrations.find((item) => item.id === id)?.done(runtimeOf(store))).toBe(true);
            }
        } finally {
            store.db.close();
        }
    });
});
