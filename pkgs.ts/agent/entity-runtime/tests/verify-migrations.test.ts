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
            journalToEvents: noop,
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

    it('成员是实例 id（bots 表）不算孤儿：028 之后 room_members 存的就是它', () => {
        const first = openTestStore(file);
        first.upsertBotProfile({
            id: 'bot-profile-task',
            type: 'task',
            name: '任务助手',
            color: '#abcdef',
            instructions: '',
            primary: true,
            modelKey: null,
            reasoningEffort: null,
            createdAt: 0,
            updatedAt: 0,
        });
        const instanceId = first.ensureBot('task', 'task-demo');
        if (instanceId === undefined) throw new Error('ensureBot 没建出实例');
        first.saveRoom({
            id: 'task-demo',
            type: 'task',
            data: { title: 'demo', status: 'open', projectId: TEST_PROJECT_ID },
            members: [],
        });
        first.setMembers('task-demo', [{ botId: instanceId, profileId: 'bot-profile-task', primary: true }]);
        first.db.close();

        // 重开不抛：实例成员是合法指向
        const second = openTestStore(file);
        try {
            expect(verifyDatabase(runtimeOf(second))).toEqual([]);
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

    it('域表孤儿行是 error：重开库直接拒绝', () => {
        const first = openTestStore(file);
        first.db
            .prepare('INSERT INTO room_entries (entity_id, seq, at, entry) VALUES (?,?,?,?)')
            .run('nobody', 1, 1, '{}');
        first.db.close();

        expect(() => openTestStore(file)).toThrowError(/自检未通过/);
    });

    it('自检自己查不了 = error，而不是静默通过（表被误删 / SQL 写错）', () => {
        // 2026-12-06：count() 以前 catch 掉返回 0，把「查不了」报成「没问题」。
        // 这里把一条 check 要读的表删掉，模拟「SQL 跑不动」—— 必须变成一条 error。
        const store = openTestStore(file);
        try {
            store.db.exec('DROP TABLE room_entries');
            const findings = verifyDatabase(runtimeOf(store));
            const broken = findings.find((item) => item.check === 'orphan-room-entries');
            expect(broken?.level).toBe('error');
            expect(broken?.detail).toMatch(/自检查询失败/);
        } finally {
            store.db.close();
        }
    });

    it('结论没有对应 item = warn（room_entries 不再可重建）', () => {
        const store = openTestStore(file);
        try {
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
