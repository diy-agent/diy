// verify-migrations.test.ts —— 迁移跑完自检：步骤 done ≠ 库是对的。
//
// 两级判据（见 ../src/verify-migrations.ts）：error 拦启动，warn 只报（记录表的孤儿行现实存在）。

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { openStore, type Store } from '../src/db';
import { TEST_PROJECT_ID, openTestStore } from './test-store';
import { verifyDatabase } from '../src/verify-migrations';

let dir = '';
let file = '';

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'diy-verify-'));
    file = join(dir, 'diy.db');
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

    it('健康的库：没有任何结论', async () => {
        const store = openTestStore(file);
        try {
            expect(verifyDatabase(runtimeOf(store))).toEqual([]);
        } finally {
            store.db.close();
        }
    });

    it('room_members 退役（076）后，那两条成员自检自动跳过，不报「检查失败」', async () => {
        /*
         * 2026-12-10（u235 步 D）：成员不再存表，两张成员自检仍然留在清单里（老库跑到一半
         * 还得有人看着）。做法是给 Check 一个 `table` 声明：表不在就 skip ——
         * 不 skip 的话 `count()` 会把「no such table」记成 error×0，建一个新库都会红。
         */
        const first = openTestStore(file);
        first.ensureBot('assistant', 'task-demo');
        first.saveChat({
            id: 'task-demo',
            type: 'task',
            data: { title: 'demo', status: 'open', projectId: TEST_PROJECT_ID },
            botId: '',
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

    it('记录表孤儿行只报 warn，不拦启动', async () => {
        const first = openTestStore(file);
        first.db
            .prepare('INSERT INTO chat_entries (chat_id, seq, at, item, search_text) VALUES (?,?,?,?,?)')
            .run('proj:nowhere', 1, 1, JSON.stringify({ type: 'chat' }), '一条历史记录');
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


    it('域表孤儿行是 error：重开库直接拒绝', async () => {
        const first = openTestStore(file);
        createLegacyEntries(first);
        /*
         * 原来这里插一条挂在「不存在的实体」上的 `room_entries` —— 那张表 085 起就退役了，
         * 2026-12-11（u249）删身份表时把那条自检也一并撤掉。改用**还活着**的 error 级判据：
         * 一条挂在不存在的任务上的 workitem（`orphan-task-workItems`）。
         */
        first.db
            .prepare('INSERT INTO work_items (task_id, id, seq, created_at, updated_at) VALUES (?,?,?,?,?)')
            .run('nobody', 'u1', 1, 1, 1);
        first.db.close();

        expect(() => openTestStore(file)).toThrowError(/自检未通过/);
    });

    it('自检自己查不了 = error，而不是静默通过（表被误删 / SQL 写错）', async () => {
        // 2026-12-06：count() 以前 catch 掉返回 0，把「查不了」报成「没问题」。
        // 这里把一条 check 要读的表删掉，模拟「SQL 跑不动」—— 必须变成一条 error。
        const store = openTestStore(file);
        try {
            store.db.exec('DROP TABLE chat_entries');
            const findings = verifyDatabase(runtimeOf(store));
            const broken = findings.find((item) => item.check === 'orphan-entity-items');
            expect(broken?.level).toBe('error');
            expect(broken?.detail).toMatch(/自检查询失败/);
        } finally {
            store.db.close();
        }
    });

    it('结论没有对应 item = warn（room_entries 不再可重建）', async () => {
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

    it('补上对应 item 之后这条就不报了（派生关系成立）', async () => {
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
                .prepare('INSERT INTO chat_entries (chat_id, item, at) VALUES (?,?,?)')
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

    it('机器事件没落到 item 上 = warn（模型会把它读成人话）', async () => {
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
                        text: '账本新增了一条WorkItem',
                        messageId: 'u-notify-1',
                        notify: { kind: 'workItems', text: '账本新增了一条WorkItem' },
                        at,
                    }),
                );
            store.db
                .prepare('INSERT INTO chat_entries (chat_id, item, at) VALUES (?,?,?)')
                .run(
                    TEST_PROJECT_ID,
                    JSON.stringify({ id: 'u-notify-1', type: 'chat', data: { text: '账本新增了一条WorkItem' } }),
                    at,
                );
            const found = verifyDatabase(runtimeOf(store)).find((item) => item.check === 'notify-not-on-item');
            expect(found?.level).toBe('warn');
            expect(found?.count).toBe(1);
        } finally {
            store.db.close();
        }
    });

    it('版本表缺一条 = error（迁移器没跑完）', async () => {
        const store = openTestStore(file);
        try {
            // 直接看自检判据：重开库会被迁移器补上，测不到这一项
            store.db.prepare("DELETE FROM migration_history WHERE id = 'create-tables'").run();
            const findings = verifyDatabase(runtimeOf(store));
            expect(findings.map((item) => item.check)).toContain('version-table');
        } finally {
            store.db.close();
        }
    });

    it('历史检索索引自检：search_text NULL / FTS 失步 / state 非 indexed 都是 error（假 done 不漏网）', async () => {
        const store = openTestStore(file);
        try {
            // ① 绕过写入路径直插一行（search_text NULL）—— 128 那种「schema 到了数据没填」的形状
            store.db
                .prepare('INSERT INTO chat_entries (chat_id, item, at) VALUES (?,?,?)')
                .run(TEST_PROJECT_ID, JSON.stringify({ type: 'chat', data: { text: '漏填的行' } }), 1);
            let findings = verifyDatabase(runtimeOf(store));
            const missing = findings.find((item) => item.check === 'history-search-text-missing-chat');
            expect(missing?.level).toBe('error');
            expect(missing?.count).toBe(1);

            // ② FTS 虚表行被删掉（触发器没同步）：行数对不上
            store.db.exec('DELETE FROM chat_entries_fts');
            findings = verifyDatabase(runtimeOf(store));
            expect(findings.find((item) => item.check === 'history-fts-count-mismatch-chat')?.level).toBe('error');
            expect(findings.find((item) => item.check === 'history-fts-count-mismatch-chat')?.count).toBe(1);

            // ③ 索引状态停在 pending（回填已删，标签该全为 indexed）
            store.db.prepare("UPDATE agent_history_index_state SET state = 'pending' WHERE source = 'chat'").run();
            findings = verifyDatabase(runtimeOf(store));
            expect(findings.find((item) => item.check === 'history-index-state-stale')?.level).toBe('error');
            expect(findings.find((item) => item.check === 'history-index-state-stale')?.count).toBe(1);
        } finally {
            store.db.close();
        }
    });

    it('fullScan=false（普通启动）：跳过全表扫描项，廉价项照查', async () => {
        /*
         * 2026-12-20：生产库 2.1GB，FTS 行数对齐 / orphan-entity-items 两条全表扫描把普通启动
         * 拖到 12.3s；openStore 在「本次没跑迁移」时传 fullScan=false。这里锁口径：
         *   · 廉价项（search_text IS NULL，走部分索引）照查；
         *   · 昂贵项（FTS 失步、orphan-entity-items）只在全量口径里出现。
         */
        const store = openTestStore(file);
        try {
            // 廉价项：绕过写入路径直插一行（search_text NULL）
            store.db
                .prepare('INSERT INTO chat_entries (chat_id, item, at) VALUES (?,?,?)')
                .run(TEST_PROJECT_ID, JSON.stringify({ type: 'chat', data: { text: '漏填的行' } }), 1);
            // 昂贵项：orphan-entity-items（挂在不存在房上）+ FTS 虚表被删（行数对不上）
            store.db
                .prepare('INSERT INTO chat_entries (chat_id, seq, at, item, search_text) VALUES (?,?,?,?,?)')
                .run('proj:nowhere', 99, 1, JSON.stringify({ type: 'chat' }), '一条历史记录');
            store.db.exec('DELETE FROM chat_entries_fts');

            const full = verifyDatabase(runtimeOf(store)).map((item) => item.check);
            expect(full).toEqual(
                expect.arrayContaining([
                    'history-search-text-missing-chat',
                    'history-fts-count-mismatch-chat',
                    'orphan-entity-items',
                ]),
            );

            const quick = verifyDatabase(runtimeOf(store), { fullScan: false }).map((item) => item.check);
            expect(quick).toContain('history-search-text-missing-chat');
            expect(quick).not.toContain('history-fts-count-mismatch-chat');
            expect(quick).not.toContain('orphan-entity-items');
        } finally {
            store.db.close();
        }
    });

    it('普通重开（无待跑迁移）：openStore 走 quick 口径，FTS 行数失步不拦启动', async () => {
        const first = openTestStore(file);
        first.db
            .prepare('INSERT INTO chat_entries (chat_id, seq, at, item, search_text) VALUES (?,?,?,?,?)')
            .run('proj:test', 1, 1, JSON.stringify({ type: 'chat' }), '一条历史记录');
        first.db.exec('DELETE FROM chat_entries_fts');
        first.db.close();

        // 没有任何待跑迁移：全表扫描项跳过 → 不抛（以前会 throw migration/verify-failed，启动就蝶）
        const second = openStore(file);
        try {
            const full = verifyDatabase(runtimeOf(second)).find((item) => item.check === 'history-fts-count-mismatch-chat');
            expect(full?.level).toBe('error');
        } finally {
            second.db.close();
        }
    });
});
