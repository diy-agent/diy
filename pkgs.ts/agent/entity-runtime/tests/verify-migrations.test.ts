// verify-migrations.test.ts —— 迁移跑完自检：步骤 done ≠ 库是对的。
//
// 两级判据（见 ../src/verify-migrations.ts）：error 拦启动，warn 只报（记录表的孤儿行现实存在）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { type Store } from '../src/db';
import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { verifyDatabase } from '../src/verify-migrations';

let dir = '';
let file = '';

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy2-verify-'));
    file = join(dir, 'diy2.db');
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe('迁移后自检（verify-migrations）', () => {
    /**
     * 造一张**老库形状**的 `room_entries`（2026-12-11 迁移 085 之后，新库里这张表已经退役）。
     *
     * 挂在它上面的三条自检只在「库还没跑到 085」时有意义 —— 这里把它们要的场景显式造出来。
     */
    function createLegacyEntries(store: Store): void {
        store.db.exec(`
            CREATE TABLE IF NOT EXISTS room_entries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                entity_id TEXT NOT NULL,
                seq INTEGER NOT NULL,
                at INTEGER NOT NULL,
                entry TEXT NOT NULL
            );
        `);
    }

    /** 拿一个只读自检能用的 runtime（迁移不在这里跑，只是喂同一份能力面） */
    function runtimeOf(store: Store) {
        const noop = (): void => undefined;
        return {
            db: store.db,
            transaction: <T>(fn: () => T): T => fn(),
            hasTable: (name: string): boolean =>
                store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(name) !==
                undefined,
            columns: (): Set<string> => new Set(),
            renameToBackup: noop,
            createSchema: noop,
            legacyRooms: noop,
            foldBots: noop,
            legacyJournal: noop,
            log: noop,
        };
    }

    it('健康的库：没有任何结论', () => {
        const store = openTestStore(file);
        try {
            expect(verifyDatabase(runtimeOf(store))).toEqual([]);
        } finally {
            store.db.close();
        }
    });

    it('room_members 退役（076）后，那两条成员自检自动跳过，不报「检查失败」', () => {
        /*
         * 2026-12-10（u235 步 D）：成员不再存表，两张成员自检仍然留在清单里（老库跑到一半
         * 还得有人看着）。做法是给 Check 一个 `table` 声明：表不在就 skip ——
         * 不 skip 的话 `count()` 会把「no such table」记成 error×0，建一个新库都会红。
         */
        const first = openTestStore(file);
        first.ensureBot('task', 'task-demo');
        first.saveChat({
            id: 'task-demo',
            type: 'task',
            data: { title: 'demo', status: 'open', projectId: TEST_PROJECT_ID },
            members: [],
        });
        expect(
            first.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='room_members'").get(),
        ).toBeUndefined();
        first.db.close();

        const second = openTestStore(file);
        try {
            const findings = verifyDatabase(runtimeOf(second));
            expect(findings.map((item) => item.check)).not.toContain('orphan-room-members-bot');
            expect(findings.map((item) => item.check)).not.toContain('orphan-room-members');
        } finally {
            second.db.close();
        }
    });

    it('记录表孤儿行只报 warn，不拦启动', () => {
        const first = openTestStore(file);
        first.db
            .prepare('INSERT INTO entity_items (entity_id, seq, at, item) VALUES (?,?,?,?)')
            .run('proj:nowhere', 1, 1, JSON.stringify({ type: 'chat' }));
        first.db.close();

        // 重开：error 级为空 → 不抛
        const second = openTestStore(file);
        try {
            const findings = verifyDatabase(runtimeOf(second));
            expect(findings.map((item) => item.check)).toEqual(['orphan-entity-items']);
            expect(findings[0]?.level).toBe('warn');
        } finally {
            second.db.close();
        }
    });

    it('flow run 没有自己的 bots 行是 error（u268 守卫）', () => {
        /*
         * 2026-12-12 裁：每个领域实体在 `bots` 有自己的行。迁移 108 只补存量；
         * 这条钉住「新建 run 必须同时建 bots 行」—— 否则 `readEntity(runId)` 读不到 bot。
         */
        const store = openTestStore(file);
        try {
            store.db
                .prepare(
                    "INSERT INTO flow_runs (id, title, template_id, stages, created_at, updated_at) VALUES ('fl-verify','t','single','[]',1,1)",
                )
                .run();
            const broken = verifyDatabase(runtimeOf(store));
            expect(broken.map((item) => item.check)).toContain('flow-runs-have-bots');
            expect(broken.find((item) => item.check === 'flow-runs-have-bots')?.level).toBe('error');
            // 补上 bots 行后消失（迁移 108 做的正是这件事）
            store.db.prepare("INSERT INTO bots (id, type, state) VALUES ('fl-verify', 'flow-run', 'active')").run();
            expect(verifyDatabase(runtimeOf(store)).map((item) => item.check)).not.toContain('flow-runs-have-bots');
        } finally {
            store.db.close();
        }
    });

    it('域表孤儿行是 error：重开库直接拒绝', () => {
        const first = openTestStore(file);
        createLegacyEntries(first);
        /*
         * 原来这里插一条挂在「不存在的实体」上的 `room_entries` —— 那张表 085 起就退役了，
         * 2026-12-11（u249）删身份表时把那条自检也一并撤掉。改用**还活着**的 error 级判据：
         * 一条挂在不存在的任务上的 unit（`orphan-task-units`）。
         */
        first.db
            .prepare('INSERT INTO task_units (task_id, id, seq, created_at, updated_at) VALUES (?,?,?,?,?)')
            .run('nobody', 'u1', 1, 1, 1);
        first.db.close();

        expect(() => openTestStore(file)).toThrowError(/自检未通过/);
    });

    it('自检自己查不了 = error，而不是静默通过（表被误删 / SQL 写错）', () => {
        // 2026-12-06：count() 以前 catch 掉返回 0，把「查不了」报成「没问题」。
        // 这里把一条 check 要读的表删掉，模拟「SQL 跑不动」—— 必须变成一条 error。
        const store = openTestStore(file);
        try {
            store.db.exec('DROP TABLE entity_items');
            const findings = verifyDatabase(runtimeOf(store));
            const broken = findings.find((item) => item.check === 'orphan-entity-items');
            expect(broken?.level).toBe('error');
            expect(broken?.detail).toMatch(/自检查询失败/);
        } finally {
            store.db.close();
        }
    });

    it('结论没有对应 item = warn（room_entries 不再可重建）', () => {
        const store = openTestStore(file);
        try {
            createLegacyEntries(store);
            store.db
                .prepare('INSERT INTO room_entries (entity_id, seq, at, entry) VALUES (?,?,?,?)')
                .run(
                    TEST_PROJECT_ID,
                    1,
                    1000,
                    JSON.stringify({
                        kind: 'conclusion',
                        botId: 'bot-x',
                        name: 'x',
                        text: '一条没有 item 的结论',
                        turn: 1,
                        turnId: 'turn-x',
                        at: 1000,
                    }),
                );
            const found = verifyDatabase(runtimeOf(store)).find((item) => item.check === 'conclusion-without-item');
            expect(found?.level).toBe('warn');
            expect(found?.count).toBe(1);
        } finally {
            store.db.close();
        }
    });

    it('补上对应 item 之后这条就不报了（派生关系成立）', () => {
        const store = openTestStore(file);
        try {
            createLegacyEntries(store);
            const at = 1000;
            store.db
                .prepare('INSERT INTO room_entries (entity_id, seq, at, entry) VALUES (?,?,?,?)')
                .run(
                    TEST_PROJECT_ID,
                    1,
                    at,
                    JSON.stringify({
                        kind: 'conclusion',
                        botId: 'bot-x',
                        name: 'x',
                        text: '有 item 了',
                        turn: 1,
                        turnId: 'turn-x',
                        at,
                    }),
                );
            store.db
                .prepare('INSERT INTO entity_items (entity_id, item, at) VALUES (?,?,?)')
                .run(
                    TEST_PROJECT_ID,
                    JSON.stringify({ id: 'c-turn-x-bot-x', type: 'chat', scope: 'trace', data: { text: '有 item 了' } }),
                    at,
                );
            const found = verifyDatabase(runtimeOf(store)).find((item) => item.check === 'conclusion-without-item');
            expect(found).toBeUndefined();
        } finally {
            store.db.close();
        }
    });

    it('机器事件没落到 item 上 = warn（模型会把它读成人话）', () => {
        const store = openTestStore(file);
        try {
            createLegacyEntries(store);
            const at = 2000;
            store.db
                .prepare('INSERT INTO room_entries (entity_id, seq, at, entry) VALUES (?,?,?,?)')
                .run(
                    TEST_PROJECT_ID,
                    1,
                    at,
                    JSON.stringify({
                        kind: 'say',
                        author: { id: 'system', name: '系统', color: '#fff', role: 'system' },
                        text: '账本新增了一条需求',
                        messageId: 'u-notify-1',
                        notify: { kind: 'units', text: '账本新增了一条需求' },
                        at,
                    }),
                );
            store.db
                .prepare('INSERT INTO entity_items (entity_id, item, at) VALUES (?,?,?)')
                .run(
                    TEST_PROJECT_ID,
                    JSON.stringify({ id: 'u-notify-1', type: 'chat', data: { text: '账本新增了一条需求' } }),
                    at,
                );
            const found = verifyDatabase(runtimeOf(store)).find((item) => item.check === 'notify-not-on-item');
            expect(found?.level).toBe('warn');
            expect(found?.count).toBe(1);
        } finally {
            store.db.close();
        }
    });

    it('版本表缺一条 = error（迁移器没跑完）', () => {
        const store = openTestStore(file);
        try {
            // 直接看自检判据：重开库会被迁移器补上，测不到这一项
            store.db.prepare("DELETE FROM schema_migrations WHERE id = 'create-tables'").run();
            const findings = verifyDatabase(runtimeOf(store));
            expect(findings.map((item) => item.check)).toContain('version-table');
        } finally {
            store.db.close();
        }
    });
});
