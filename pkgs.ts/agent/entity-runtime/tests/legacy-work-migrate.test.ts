// legacy-work-migrate.test.ts —— 迁移 153（2026-12-28，u52 遗留数据重构）：
//   · 旧子 Work → 父 Work 的代表 WorkItem + 子 WorkItem 重编号迁入；
//   · 旧 task bot → worker bot + released 历史租约（session_id = task id，零拷贝）；
//   · 无 WorkItem 的旧 Work 补代表条目；作者 / deliverable / receipt 补值；
//   · journal / artifacts 归父（artifacts 撞 UNIQUE 合并）；delegates 边 / 子 task / legacy delegation 清理；
//   · 幂等重跑无变化。
import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';

import {
    TEST_PROJECT_ID,
    applyWorkNaming,
    openTestStore,
    recreateLegacyWorkTables,
    rewindLegacyCleanup,
    rewindWorkNaming,
} from './test-store';

function runtimeOf(store: ReturnType<typeof openTestStore>): MigrationRuntime {
    const hasTable = (name: string): boolean =>
        store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const columns = (table: string): Set<string> =>
        new Set(
            (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
        );
    return {
        db: store.db,
        transaction: <T>(fn: () => T): T => {
            store.db.exec('BEGIN IMMEDIATE');
            try {
                const result = fn();
                store.db.exec('COMMIT');
                return result;
            } catch (error) {
                store.db.exec('ROLLBACK');
                throw error;
            }
        },
        hasTable,
        columns,
        log: () => undefined,
    } as unknown as MigrationRuntime;
}

type Store = ReturnType<typeof openTestStore>;

function seedLegacy(store: Store): void {
    const db = store.db;
    /*
     * 迁移 153 是历史迁移（跑在 156 删列之前）：测试时把 156 删掉的 origin / entity_kind 列加回来，
     * 并临时忽略 type CHECK（老库还有 type='task' 的 bot，153 会把它们转成 worker）。
     */
    db.exec('ALTER TABLE agent_bots ADD COLUMN origin TEXT');
    db.exec('ALTER TABLE agent_bots ADD COLUMN entity_kind TEXT');
    db.exec('PRAGMA ignore_check_constraints = ON');
    // 目录 bot + 旧 task bot（type='task'，软删）+ 孤儿 task bot
    db.prepare(
        "INSERT INTO agent_bots (id, type, domain_id, root_dir, origin, entity_kind, instructions, color) VALUES ('dir-bot','project',?, '/tmp/p', 'entity','dir','dir','#7cc4ff')",
    ).run(TEST_PROJECT_ID);
    const bot = db.prepare(
        "INSERT INTO agent_bots (id, type, domain_id, model_key, deleted_at, color, instructions, reasoning_effort, state) VALUES (?, 'task', ?, 'm', 12345, '#c084fc', 'task bot', 'low', 'active')",
    );
    bot.run('bot-p', 't-parent');
    bot.run('bot-c', 't-child');
    bot.run('bot-n', 't-empty');
    bot.run('bot-orphan', 't-gone');
    const work = db.prepare(
        'INSERT INTO work_tasks (id, number, title, project_id, dir, status, closed_at, pinned_at, created_at, updated_at, owner_bot_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    );
    work.run('t-parent', 10, '父 Work', TEST_PROJECT_ID, null, 'open', null, 777, 100, 200, 'dir-bot');
    work.run('t-child', 11, '子 Work 标题', TEST_PROJECT_ID, null, 'closed', 500, null, 300, 400, 'dir-bot');
    work.run('t-empty', 12, '无条目旧 Work', TEST_PROJECT_ID, null, 'closed', 900, null, 700, 800, 'dir-bot');
    db.prepare('UPDATE work_tasks SET owner_bot_id = ? WHERE id IN (?,?)').run('dir-bot', 't-parent', 't-empty');

    // 父 Work 已有 1 条 WorkItem（number=1）；计数器推进到 5 测「不重号」
    db.prepare(
        'INSERT INTO work_items (task_id, id, number, workitem, source_message_id, status, seq, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
    ).run('t-parent', 'u1', 1, '父已有条目', '', 'open', 1, 50, 50);
    db.prepare('INSERT INTO work_counters (scope, next) VALUES (?,?)').run('workitemnum:t-parent', 5);

    // 子 Work 的 2 条 WorkItem（旧字段全空）
    const item = db.prepare(
        'INSERT INTO work_items (task_id, id, number, workitem, source_message_id, status, seq, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)',
    );
    item.run('t-child', 'u1', 1, '子条目一', 'm1', 'done', 1, 310, 320);
    item.run('t-child', 'u2', 2, '子条目二\n补充行', '', 'open', 2, 330, 340);

    // delegates 边（父 → 子）+ 一条别的边（折到父）
    db.prepare("INSERT INTO work_links (from_id, to_id, kind) VALUES (?,?, 'delegates')").run('t-parent', 't-child');
    db.prepare("INSERT INTO work_links (from_id, to_id, kind) VALUES (?,?, 'related')").run('t-child', 't-empty');

    // 子 Work 的 journal（一条挂 u1、一条任务级）+ 父的 journal
    const journal = db.prepare(
        'INSERT INTO work_journal (chat_id, at, kind, text, workitem_id, search_text) VALUES (?,?,?,?,?,?)',
    );
    journal.run('t-child', 1, 'decision', '子一决策', 'u1', '子一决策');
    journal.run('t-child', 2, 'progress', '子任务级日志', null, '子任务级日志');
    journal.run('t-parent', 3, 'decision', '父日志', 'u1', '父日志');

    // 子 Work 的 artifacts：撞父的 UNIQUE(chat_id,url) 一条、独立两条；另有不可达孤儿一条
    const artifact = db.prepare(
        'INSERT INTO work_artifacts (id, chat_id, workitem_id, kind, url, label, status, source_message_id, created_at, title) VALUES (?,?,?,?,?,?,?,?,?,?)',
    );
    artifact.run('art-p1', 't-parent', '', 'doc', 'docs/a.md', '', 'live', '', 10, '父标题');
    artifact.run('art-c1', 't-child', 'u1', 'doc', 'docs/a.md', 'child-a', 'live', '', 11, '');
    artifact.run('art-c2', 't-child', '', 'doc', 'docs/b.md', 'child-b', 'live', '', 12, '');
    artifact.run('art-c3', 't-child', 'u2', 'doc', 'docs/c.md', 'child-c', 'live', '', 13, '');
    artifact.run('art-orphan', 'ghost-chat', '', 'doc', 'docs/x.md', 'x', 'live', '', 14, '');

    // 迁移 154 之后 work_delegations 已是新形态（无 parent_work_id 等旧列）；
    // 本用例测的是 153 对旧库的改写 → 先把表还原成 153 之前的旧形态再种数据。
    db.exec('DROP TABLE IF EXISTS work_delegations');
    db.exec(`
        CREATE TABLE work_delegations (
            id TEXT PRIMARY KEY,
            parent_task_id TEXT NOT NULL,
            parent_batch_id TEXT,
            parent_workitem_id TEXT,
            child_task_id TEXT,
            child_batch_id TEXT,
            request_id TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 1,
            attempt INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL DEFAULT 'creating',
            summary TEXT,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            lease_id TEXT,
            UNIQUE (parent_task_id, request_id)
        )
    `);
    // legacy delegation（lease_id NULL；批列非空；一条缺 parent_workitem_id、一条已有）
    const deleg = db.prepare(
        'INSERT INTO work_delegations (id, parent_task_id, parent_batch_id, parent_workitem_id, child_task_id, child_batch_id, request_id, revision, attempt, status, created_at, updated_at, lease_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
    );
    deleg.run('dlg-legacy', 't-parent', '1', null, 't-child', '2', 'req-1', 1, 1, 'settled', 1, 2, null);
    deleg.run('dlg-legacy2', 't-parent', null, 'u1', 't-child', null, 'req-2', 1, 1, 'settled', 3, 4, null);

    // 大表（零拷贝）：旧 task 房的 chat_entries + 旧 task bot 的 session messages
    db.prepare('INSERT INTO chat_entries (chat_id, item, at, search_text) VALUES (?,?,?,?)').run(
        't-child',
        '{"type":"chat","text":"old"}',
        10,
        'old',
    );
    db.prepare('INSERT INTO agent_session_messages (bot_id, at, kind, message, search_text) VALUES (?,?,?,?,?)').run(
        'bot-c',
        '10',
        'message',
        '{"text":"old"}',
        'old',
    );
    // 迁移 153 会把 task bot 全部转成 worker（符合 CHECK）—— 恢复约束检查
    db.exec('PRAGMA ignore_check_constraints = OFF');
}

function snapshot(store: Store): string {
    const tables = [
        'work_works',
        'work_items',
        'work_links',
        'work_journal',
        'work_artifacts',
        'agent_bots',
        'work_worker_leases',
        'work_delegations',
        'work_counters',
        'chat_entries',
        'agent_session_messages',
    ];
    const out: Record<string, unknown[]> = {};
    for (const table of tables) {
        out[table] = store.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
    }
    return JSON.stringify(out);
}

describe('legacy-work-migrate 迁移 153', () => {
    function migrated() {
        const store = openTestStore(':memory:');
        // 153 是 162 之前的历史迁移（当时还有 work_worker_leases 等旧表）：先重建那四张旧表
        recreateLegacyWorkTables(store);
        const rt = runtimeOf(store);
        const migration = migrations.find((item) => item.id === 'legacy-work-migrate');
        expect(migration).toBeDefined();
        if (migration === undefined) throw new Error('missing migration');
        // 153 是历史迁移（跑在 157 改名之前）：先把 schema 摆回 156 形态，跑完再前推到 157 形态
        // 153 跑在 159 之前：那四样（work_links / chat_focus_work / pinned_at / assignee_bot_id）先摆回来（在 157 改名之前调）
        rewindLegacyCleanup(store);
        rewindWorkNaming(store);
        seedLegacy(store);
        expect(migration.done(rt)).toBe(false);
        migration.up(rt);
        applyWorkNaming(store);
        return { store, rt, migration };
    }

    it('子 Work 并入父 Work：代表条目 + 子条目重编号 + journal/artifacts 归父', () => {
        const { store } = migrated();
        const parentItems = store.db
            .prepare(
                'SELECT id, number, seq, status, workitem, assignee_bot_id, deliverable, receipt FROM work_items WHERE work_id = ? ORDER BY seq',
            )
            .all('t-parent') as Array<Record<string, unknown>>;
        expect(parentItems.map((row) => row['id'])).toEqual(['u1', 'u5', 'u6', 'u7']);
        expect(parentItems.map((row) => row['number'])).toEqual([1, 5, 6, 7]);
        // 子 Work 的代表条目：u5（原父计数器 next=5）
        const rep = parentItems[1]!;
        expect(rep['workitem']).toBe('原 #11 子 Work 标题');
        expect(rep['status']).toBe('closed');
        expect(rep['assignee_bot_id']).toBe('bot-c');
        expect(String(rep['deliverable'])).toContain('历史回填');
        expect(String(rep['receipt'])).toContain('t-child');
        // 子条目迁入并带原号前缀
        expect(parentItems[2]).toMatchObject({
            status: 'done',
            workitem: '[原 #11] 子条目一',
            assignee_bot_id: 'bot-c',
        });
        expect(parentItems[2]?.['deliverable']).toContain('历史回填');
        expect(String(parentItems[3]?.['workitem'])).toBe('[原 #11] 子条目二\n补充行');
        expect(parentItems[3]).toMatchObject({ status: 'open', assignee_bot_id: 'bot-c' });
        // 父自己的旧条目（u1）补 assignee / deliverable / receipt
        expect(parentItems[0]).toMatchObject({ assignee_bot_id: 'bot-p', status: 'open' });
        expect(String(parentItems[0]?.['deliverable'])).toContain('历史回填');
        // 计数器推进到 8（下一次发号）
        const counter = store.db
            .prepare('SELECT next FROM work_counters WHERE scope = ?')
            .get('workitemnum:t-parent') as { next: number } | undefined;
        expect(counter?.next).toBe(8);

        // 子 task / delegates 边已删；别的边折到父
        expect(store.workOf('t-child')).toBeUndefined();
        expect(store.db.prepare("SELECT COUNT(*) AS n FROM work_links WHERE kind='delegates'").get()).toEqual({ n: 0 });
        expect(store.db.prepare('SELECT from_id, to_id, kind FROM work_links').all()).toEqual([
            { from_id: 't-parent', to_id: 't-empty', kind: 'related' },
        ]);

        // journal：子日志归父，workitem_id 映射（u1→u6，空→代表 u5），FTS chat_id 同步
        const journals = store.db
            .prepare('SELECT chat_id, text, workitem_id FROM work_journal ORDER BY seq')
            .all() as Array<Record<string, unknown>>;
        expect(journals).toEqual([
            { chat_id: 't-parent', text: '子一决策', workitem_id: 'u6' },
            { chat_id: 't-parent', text: '子任务级日志', workitem_id: 'u5' },
            { chat_id: 't-parent', text: '父日志', workitem_id: 'u1' },
        ]);
        // FTS 触发器随 search_text 自更新保持行数对齐（contentless 表读不出 chat_id 列）
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM work_journal_fts').get()).toEqual({ n: 3 });

        // artifacts：撞 UNIQUE 合并成一条（父行存活、补缺失字段）；独立条目迁父并映射 workitem；孤儿删除
        const artifacts = store.db
            .prepare('SELECT id, chat_id, workitem_id, url, label, title FROM work_artifacts ORDER BY id')
            .all() as Array<Record<string, unknown>>;
        expect(artifacts.map((row) => row['id'])).toEqual(['art-c2', 'art-c3', 'art-p1']);
        expect(artifacts[0]).toMatchObject({
            chat_id: 't-parent',
            workitem_id: 'u5',
            url: 'docs/b.md',
            label: 'child-b',
        });
        expect(artifacts[1]).toMatchObject({
            chat_id: 't-parent',
            workitem_id: 'u7',
            url: 'docs/c.md',
            label: 'child-c',
        });
        expect(artifacts[2]).toMatchObject({
            chat_id: 't-parent',
            workitem_id: 'u6',
            url: 'docs/a.md',
            label: 'child-a',
            title: '父标题',
        });
    });

    it('旧 task bot → worker bot + 历史租约；162 迁移后 workerChatOf 可解析；孤儿 bot 删除', () => {
        const { store } = migrated();
        const bots = store.db
            .prepare(
                'SELECT id, type, origin, deleted_at, parent_bot_id, color, instructions FROM agent_bots ORDER BY id',
            )
            .all() as Array<Record<string, unknown>>;
        expect(bots.map((row) => row['id'])).toEqual(['bot-c', 'bot-n', 'bot-p', 'dir-bot']);
        for (const id of ['bot-c', 'bot-n', 'bot-p']) {
            const row = bots.find((bot) => bot['id'] === id)!;
            expect(row).toMatchObject({
                type: 'worker',
                origin: 'worker',
                deleted_at: null,
                parent_bot_id: 'dir-bot',
                color: '#fbbf24',
            });
            expect(String(row['instructions'])).toContain('worker 视角');
        }
        expect(store.db.prepare("SELECT 1 AS x FROM agent_bots WHERE id = 'bot-orphan'").get()).toBeUndefined();

        const leases = store.db
            .prepare(
                'SELECT id, work_id, parent_bot_id, worker_bot_id, session_id, fencing_token, status, heartbeat_at, expires_at, created_at, updated_at, ended_at FROM work_worker_leases ORDER BY session_id',
            )
            .all() as Array<Record<string, unknown>>;
        expect(leases).toEqual([
            {
                id: 'wl-legacy-t-child',
                work_id: 't-parent',
                parent_bot_id: 'dir-bot',
                worker_bot_id: 'bot-c',
                session_id: 't-child',
                fencing_token: 2,
                status: 'released',
                heartbeat_at: 300,
                expires_at: 300,
                created_at: 300,
                updated_at: 500,
                ended_at: 500,
            },
            {
                id: 'wl-legacy-t-empty',
                work_id: 't-empty',
                parent_bot_id: 'dir-bot',
                worker_bot_id: 'bot-n',
                session_id: 't-empty',
                fencing_token: 1,
                status: 'released',
                heartbeat_at: 700,
                expires_at: 700,
                created_at: 700,
                updated_at: 900,
                ended_at: 900,
            },
            {
                id: 'wl-legacy-t-parent',
                work_id: 't-parent',
                parent_bot_id: 'dir-bot',
                worker_bot_id: 'bot-p',
                session_id: 't-parent',
                fencing_token: 1,
                status: 'released',
                heartbeat_at: 100,
                expires_at: 100,
                created_at: 100,
                updated_at: 100,
                ended_at: null,
            },
        ]);
        const leaseCounters = store.db
            .prepare("SELECT scope, next FROM work_counters WHERE scope LIKE 'lease:%' ORDER BY scope")
            .all() as Array<{ scope: string; next: number }>;
        expect(leaseCounters).toEqual([
            { scope: 'lease:t-empty', next: 2 },
            { scope: 'lease:t-parent', next: 3 },
        ]);

        // 162 上线后 workerChatOf 读 work_works 的执行者列（不再读旧租约表）——先历史迁移 162 把租约并回 Work 行
        const m162 = migrations.find((item) => item.id === 'work-model-collapse');
        expect(m162).toBeDefined();
        m162?.up(runtimeOf(store));
        // 旧会话可解析（152 起租约是 Work 级、标题用 Work 标题）：子会话归父 Work
        const childChat = store.workerChatOf('t-child');
        expect(childChat).toMatchObject({
            id: 't-child',
            type: 'worker',
            botId: 'bot-c',
            data: { workId: 't-parent', title: '父 Work' },
        });
        const emptyChat = store.workerChatOf('t-empty');
        expect(emptyChat).toMatchObject({
            id: 't-empty',
            type: 'worker',
            botId: 'bot-n',
            data: { workId: 't-empty', title: '无条目旧 Work' },
        });
        const parentChat = store.workerChatOf('t-parent');
        expect(parentChat?.data['title']).toBe('父 Work');

        // 零拷贝：旧房条目与 session 消息原地不动
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM chat_entries WHERE chat_id = ?').get('t-child')).toEqual({
            n: 1,
        });
        expect(
            store.db.prepare('SELECT COUNT(*) AS n FROM agent_session_messages WHERE bot_id = ?').get('bot-c'),
        ).toEqual({ n: 1 });
    });

    it('无 WorkItem 的旧 Work 补代表条目；pinned_at 清空；legacy delegation 改新形态', () => {
        const { store } = migrated();
        const items = store.db
            .prepare(
                'SELECT id, number, status, workitem, assignee_bot_id, deliverable, receipt FROM work_items WHERE work_id = ?',
            )
            .all('t-empty') as Array<Record<string, unknown>>;
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
            id: 'u1',
            number: 1,
            status: 'closed',
            workitem: '无条目旧 Work',
            assignee_bot_id: 'bot-n',
        });
        expect(String(items[0]?.['deliverable'])).toContain('历史回填');
        expect(String(items[0]?.['receipt'])).toContain('#12');
        // 所有 WorkItem 补齐 deliverable / receipt
        const missing = store.db
            .prepare("SELECT COUNT(*) AS n FROM work_items WHERE deliverable = '' OR receipt = ''")
            .get() as { n: number };
        expect(missing.n).toBe(0);

        const pinned = store.db.prepare('SELECT pinned_at FROM work_works WHERE id = ?').get('t-parent') as {
            pinned_at: number | null;
        };
        expect(pinned.pinned_at).toBeNull();

        const delegations = store.db
            .prepare(
                'SELECT id, parent_batch_id, child_batch_id, lease_id, parent_workitem_id FROM work_delegations ORDER BY id',
            )
            .all() as Array<Record<string, unknown>>;
        expect(delegations).toEqual([
            {
                id: 'dlg-legacy',
                parent_batch_id: null,
                child_batch_id: null,
                lease_id: 'wl-legacy-t-child',
                parent_workitem_id: 'u5',
            },
            {
                id: 'dlg-legacy2',
                parent_batch_id: null,
                child_batch_id: null,
                lease_id: 'wl-legacy-t-child',
                parent_workitem_id: 'u1',
            },
        ]);
    });

    it('幂等：重跑 up 无任何变化；done 从 false 变 true', () => {
        const { store, rt, migration } = migrated();
        expect(migration.done(rt)).toBe(true);
        const before = snapshot(store);
        migration.up(rt);
        expect(snapshot(store)).toBe(before);
        expect(migration.done(rt)).toBe(true);
        store.db.close();
    });
});
