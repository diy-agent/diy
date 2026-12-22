// unit-single-level-migration.test.ts —— 064 号迁移：账本从「两级」并成「一级」。
//
// 为什么单独测它：这是**会删行**的迁移（子项并进父条后 DELETE），错一次就少一段人话。
// 所以三条硬要求：
//   1. **一个字不丢**：子项的 requirement（空则 title）作为列表项追加到父的 requirement 末尾，
//      孙辈先并进儿子、儿子带着孙子的文字再并进父（顺序错了就丢一层）
//   2. **引用不悬空**：子项名下挂的产物（`artifacts.unit_id`）改挂到父上
//   3. **幂等**：再跑一次什么都不做（`parent_id` 已全 NULL + owner 列已在）
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

const m64 = migrations.find((migration) => migration.id === 'unit-single-level');

let dir = '';
let db: DatabaseSync;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy2-unit-level-'));
    db = new DatabaseSync(join(dir, 'diy2.db'));
    // 迁移前的老形状：有 parent_id、没有 owner
    db.exec(`
        CREATE TABLE task_units (
            task_id TEXT NOT NULL,
            id TEXT NOT NULL,
            title TEXT NOT NULL,
            requirement TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'open',
            parent_id TEXT,
            seq INTEGER NOT NULL DEFAULT 1,
            number INTEGER NOT NULL DEFAULT 0,
            checks TEXT NOT NULL DEFAULT '[]',
            plan TEXT NOT NULL DEFAULT '',
            body TEXT NOT NULL DEFAULT '',
            source_message_id TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (task_id, id)
        );
        CREATE TABLE artifacts (
            entity_id TEXT NOT NULL,
            unit_id TEXT NOT NULL DEFAULT '',
            url TEXT NOT NULL
        );
        CREATE TABLE events (
            seq INTEGER PRIMARY KEY AUTOINCREMENT,
            at INTEGER NOT NULL,
            event TEXT NOT NULL,
            subject TEXT NOT NULL,
            actor TEXT,
            data TEXT NOT NULL
        );
    `);
});

afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
});

/** 最小可用的迁移宿主：064 只用 db / hasTable / columns / log */
function runtime(): MigrationRuntime {
    return {
        db,
        transaction: (fn) => fn(),
        hasTable: (name) =>
            db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined,
        columns: (table) => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name)),
        renameToBackup: () => undefined,
        createSchema: () => undefined,
        legacyRooms: () => undefined,
        foldBots: () => undefined,
        legacyJournal: () => undefined,
        offloadToolOutputs: () => ({ offloaded: 0, bytesMoved: 0, failed: 0 }),
        sessionStorage: {
            renameBotKeyInRoom: () => ({ renamed: 0, dropped: 0 }),
            collapseRoomKey: () => ({ renamed: 0, dropped: 0 }),
            legacyCount: () => ({ rows: 0, files: 0 }),
            migrate: () => ({ migrated: 0, skipped: 0, dropped: false }),
            verify: () => ({ ok: '', problems: [] }),
        },
        log: () => undefined,
    };
}

function seed(
    rows: Array<{
        id: string;
        title: string;
        requirement?: string;
        parent?: string | null;
        number?: number;
        checks?: Array<{ id?: string; text: string; botDone?: boolean; humanDone?: boolean; note?: string }>;
    }>,
): void {
    const insert = db.prepare(
        'INSERT INTO task_units (task_id, id, title, requirement, parent_id, number, checks) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    for (const row of rows) {
        insert.run(
            't1',
            row.id,
            row.title,
            row.requirement ?? '',
            row.parent ?? null,
            row.number ?? 0,
            JSON.stringify(row.checks ?? []),
        );
    }
}

function rows(): Array<{ id: string; requirement: string; parent_id: string | null }> {
    return db
        .prepare('SELECT id, requirement, parent_id FROM task_units ORDER BY seq, id')
        .all() as unknown as Array<{ id: string; requirement: string; parent_id: string | null }>;
}

describe('064 unit-single-level', () => {
    it('子项并进父条的 requirement（列表项），子行删除，parent_id 归零', async () => {
        seed([
            { id: 'g', title: '导出能用', requirement: '用户原话：导出得能用\n\n- 旧的一条' },
            { id: 'a', title: '点一下真落文件', parent: 'g' },
            { id: 'b', title: '首末轮都在', requirement: '首末轮都在，别只导当前页', parent: 'g' },
        ]);
        m64!.up(runtime());

        const left = rows();
        expect(left.map((row) => row.id)).toEqual(['g']);
        expect(left[0]!.parent_id).toBeNull();
        // 子项的「文字」= requirement 为主，空则 title；按 seq 顺序追加
        // 追加时每条之间空一行（子项各成一段，读起来分得开）
        expect(left[0]!.requirement).toBe(
            [
                '用户原话：导出得能用',
                '',
                '- 旧的一条',
                '',
                '- 点一下真落文件',
                '',
                '- 首末轮都在，别只导当前页',
            ].join('\n'),
        );
    });

    it('孙辈先并进儿子，儿子带着孙子的文字再并进父 —— 一个字不丢', async () => {
        seed([
            { id: 'g', title: '父' },
            { id: 'c', title: '子', parent: 'g' },
            { id: 'x', title: '孙', parent: 'c' },
        ]);
        m64!.up(runtime());

        const left = rows();
        expect(left.map((row) => row.id)).toEqual(['g']);
        expect(left[0]!.requirement).toContain('- 子');
        expect(left[0]!.requirement).toContain('- 孙');
    });

    it('子项的验收追加到父的 checks（note 标来源子项，id 重排不撞车）', async () => {
        // 2026-12-09 复审 A 条：只并文字会让 531 条人写的验收凭空消失 —— 这里钉住它们要搬过去
        seed([
            { id: 'g', title: '父', number: 1, checks: [{ text: '父自己的验收' }] },
            {
                id: 'a',
                title: '子一',
                parent: 'g',
                number: 2,
                checks: [
                    { text: '点一下真落文件', note: '人工写的备注', humanDone: false },
                    { text: '首末轮都在', humanDone: true },
                ],
            },
        ]);
        m64!.up(runtime());

        const raw = db.prepare("SELECT checks FROM task_units WHERE id = 'g'").get() as { checks: string };
        const checks = JSON.parse(raw.checks) as Array<{ id: string; text: string; humanDone?: boolean; note?: string }>;
        expect(checks.map((check) => check.id)).toEqual(['c1', 'c2', 'c3']);
        expect(checks.map((check) => check.text)).toEqual(['父自己的验收', '点一下真落文件', '首末轮都在']);
        // 人之前勾过的那条勾跟着走
        expect(checks[1]!.humanDone ?? false).toBe(false);
        expect(checks[2]!.humanDone).toBe(true);
        // 来源标清楚：用**标题**（号不回收，写号等于引一条已删的行）；原本有 note 的接在后面
        expect(checks[1]!.note).toContain('来自子项「子一」');
        expect(checks[1]!.note).toContain('人工写的备注');
        expect(checks[1]!.note).not.toContain('#2');
    });

    it('子项名下的产物改挂到父上（不留指向已删行的 unit_id）', async () => {
        seed([
            { id: 'g', title: '父' },
            { id: 'a', title: '子', parent: 'g' },
        ]);
        db.prepare('INSERT INTO artifacts (entity_id, unit_id, url) VALUES (?, ?, ?)').run('t1', 'a', 'http://lab');
        m64!.up(runtime());

        const [artifact] = db.prepare('SELECT unit_id FROM artifacts').all() as unknown as Array<{ unit_id: string }>;
        expect(artifact!.unit_id).toBe('g');
    });

    it('删子行之前把身份留档：status / source / plan / checks 都在 unit.dropped 事件里', async () => {
        // 2026-12-09 复审：子项并进父条后，它的状态（473 条已完成）、来源（528 条）、
        // 计划（255 条）原来一并消失 —— 完成事实变成一行无状态文字。
        seed([{ id: 'g', title: '父', number: 1 }, { id: 'a', title: '子事项', parent: 'g', number: 2 }]);
        db.prepare("UPDATE task_units SET status = 'closed', source_message_id = 'u-abc', plan = '先改导出再补测试' WHERE id = 'a'").run();
        m64!.up(runtime());

        const events = db
            .prepare("SELECT event, subject, data FROM events WHERE event = 'task.unit.dropped'")
            .all() as Array<{ event: string; subject: string; data: string }>;
        expect(events).toHaveLength(1);
        expect(events[0]!.subject).toBe('t1');
        const data = JSON.parse(events[0]!.data) as Record<string, unknown>;
        expect(data).toMatchObject({ id: 'a', title: '子事项', status: 'closed', source: 'u-abc', plan: '先改导出再补测试' });
    });

    it('父行不存在的子项：不静默删，拍平成顶层留着', async () => {
        seed([
            { id: 'g', title: '正常的父' },
            { id: 'a', title: '正常的子', parent: 'g' },
            { id: 'lost', title: '父没了的子项', parent: 'ghost' },
        ]);
        const logs: string[] = [];
        const rt = runtime();
        m64!.up({ ...rt, log: (message) => logs.push(message) });

        const left = rows();
        // 孤儿仍在（文字没丢），只是没了挂点
        expect(left.map((row) => row.id).sort()).toEqual(['g', 'lost']);
        expect(left.find((row) => row.id === 'lost')?.parent_id).toBeNull();
        expect(logs.join('\n')).toMatch(/1 条子项父行不存在/);
    });

    it('补 owner 列（空 = 待认领），并且幂等：再跑一次不改数据', async () => {
        seed([
            { id: 'g', title: '父' },
            { id: 'a', title: '子', parent: 'g' },
        ]);
        m64!.up(runtime());
        m64!.up(runtime()); // 第二次：done() 为真就没有调 up 的机会，这里直说 up 本身也不该出错

        expect(m64!.done(runtime())).toBe(true);
        const left = rows();
        expect(left.map((row) => row.id)).toEqual(['g']);
        expect(left[0]!.requirement).toBe('父\n\n- 子');
        const columns = (db.prepare('PRAGMA table_info(task_units)').all() as Array<{ name: string }>).map((c) => c.name);
        expect(columns).toContain('owner');
    });

    it('父链成环的脏数据：不删行，拍平成顶层，且日志只点这一条（不误报正常并入的）', async () => {
        seed([
            { id: 'g', title: '正常的父' },
            { id: 'a', title: '正常的子', parent: 'g' },
            { id: 'x', title: '环上的一', parent: 'y' },
            { id: 'y', title: '环上的二', parent: 'x' },
        ]);
        const logs: string[] = [];
        const rt = runtime();
        m64!.up({ ...rt, log: (message) => logs.push(message) });

        const left = rows();
        // 正常的并掉了；环上那两条留着（文字没丢），只是挂点归零
        expect(left.map((row) => row.id).sort()).toEqual(['g', 'x', 'y']);
        expect(left.every((row) => row.parent_id === null)).toBe(true);
        expect(left.find((row) => row.id === 'g')?.requirement).toBe('正常的父\n\n- 正常的子');
        expect(logs.join('\n')).toMatch(/2 行父链成环/);
    });

    it('新库（没有 parent_id 列）什么都不做：done 直接成立', async () => {
        db.exec('DROP TABLE task_units; CREATE TABLE task_units (task_id TEXT, id TEXT, title TEXT, owner TEXT)');
        expect(m64!.done(runtime())).toBe(true);
        expect(() => m64!.up(runtime())).not.toThrow();
    });
});
