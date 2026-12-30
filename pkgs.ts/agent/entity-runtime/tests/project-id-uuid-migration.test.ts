// project-id-uuid-migration.test.ts —— 旧项目 id（proj:diy / proj:cops）→ UUIDv7 并清洗引用（u42）。
//
// 钉：域表引用列 / chat_id 各表 / FTS chat_id / item 结构化字段 / /project/ 链接都改指新 id；
// 正文散文里的裸 `proj:diy` 与工具输出里的结构化快照不动；重复跑幂等。

import { describe, expect, it } from 'vitest';

import { migrations, type MigrationRuntime } from '@diy-agent/migration';
import type { Item } from '@diy-agent/protocol';

import { applyWorkNaming, openTestStore, rewindWorkNaming, seedBot } from './test-store';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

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

function countOf(store: ReturnType<typeof openTestStore>, sql: string, ...params: Array<string | number>): number {
    return Number((store.db.prepare(sql).get(...params) as { n: number }).n);
}

describe('project-id-uuid 迁移', () => {
    it('旧项目换 UUIDv7，各表 chat_id / domain_id / project_id 与 item 字段、/project/ 链接一起清洗', async () => {
        const store = openTestStore();
        const migration = migrations.find((item) => item.id === 'project-id-uuid');
        expect(migration).toBeDefined();
        if (migration === undefined) return;

        // ── 造旧数据（迁移已跑过的库里再种回旧 id，模拟升前库）────────────────
        store.saveProject({ id: 'proj:diy', name: 'diy', dir: '~/git/diy/diy', createdAt: 100 });
        store.saveProject({ id: 'proj:cops', name: 'cops', dir: '~/git/cops', createdAt: 200 });
        store.saveWork({
            id: 'task:t-001',
            title: '任务树与多会话',
            summary: '',
            body: '',
            projectId: 'proj:diy',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        store.saveWork({
            id: 'task:t-002',
            title: 'cops 任务',
            summary: '',
            body: '',
            projectId: 'proj:cops',
            dir: null,
            status: 'open',
            closedAt: null,
            pinnedAt: null,
        });
        seedBot(store, { id: 'bot-diy', type: 'project', domainId: 'proj:diy' });
        seedBot(store, { id: 'bot-cops', type: 'project', domainId: 'proj:cops' });

        // 房间条目：chat 项（结构化 origin + 正文里 /project/diy 链接 + 裸 proj:diy 散文 + mentions）
        const chatItem = store.appendItem('proj:diy', {
            id: 'c-1',
            seq: 1,
            turnId: 'turn-1',
            type: 'chat',
            at: 10,
            status: 'done',
            author: { id: 'bot-diy', name: 'diy', color: '#000', role: 'bot' },
            origin: { chatId: 'proj:diy', botId: 'bot-cops', name: 'cops' },
            data: {
                text: '看 [diy](/project/diy) 与 /project/proj:diy；旧 id proj:diy 是历史；再点 /project/diy-extra 不该改',
                mentions: [
                    { kind: 'project', id: 'proj:diy', title: 'diy' },
                    { kind: 'task', id: 'task:t-001', number: 1, title: '任务树与多会话' },
                ],
            },
        } as unknown as Item);
        // tool 项：args / result 里的项目字段是历史快照不动；但 /project/ 链接要改
        const toolItem = store.appendItem('proj:diy', {
            id: 'tool-1',
            seq: 2,
            turnId: 'turn-1',
            type: 'tool',
            at: 11,
            status: 'done',
            data: {
                name: 'bash',
                args: { command: 'curl http://x/project/diy' },
                result: '{"projectId":"proj:diy","link":"/project/cops"}',
            },
        } as unknown as Item);

        store.db
            .prepare(
                'INSERT INTO chat_deliveries (chat_id, message_id, bot_id, state, updated_at, mode, turn, turn_id, text) VALUES (?,?,?,?,?,?,?,?,?)',
            )
            .run('proj:diy', 'm-1', 'bot-diy', 'pending', 1, 'queue', 1, 'turn-1', 'hi');
        store.db
            .prepare('INSERT INTO chat_asks (ask_id, chat_id, at, request, state) VALUES (?,?,?,?,?)')
            .run('ask-1', 'proj:diy', 1, '{"askId":"ask-1","questions":[]}', 'pending');
        store.db
            .prepare('INSERT INTO chat_read (chat_id, last_read_seq, updated_at) VALUES (?,?,?)')
            .run('proj:diy', 5, 1);
        store.appendJournal('proj:diy', { kind: 'progress', text: '进度' });
        store.db
            .prepare('INSERT INTO agent_turns (chat_id, turn_id, bot_id, turn, started_at) VALUES (?,?,?,?,?)')
            .run('proj:diy', 'turn-1', 'bot-diy', 1, 1);
        store.db
            .prepare(
                'INSERT INTO work_artifacts (id, chat_id, workitem_id, kind, url, label, status, source_message_id, created_at, title) VALUES (?,?,?,?,?,?,?,?,?,?)',
            )
            .run('art-1', 'other-room', 'u1', 'link', 'http://127.0.0.1:1/project/proj:diy', 'x/project/diy', 'done', '', 1, '产物');
        store.db
            .prepare('INSERT INTO work_artifacts (id, chat_id, workitem_id, kind, url, label, status, source_message_id, created_at, title) VALUES (?,?,?,?,?,?,?,?,?,?)')
            .run('art-2', 'other-room', 'u1', 'link', 'https://x/project/diy-extra', 'diy-extra', 'done', '', 1, '另一项目');
        // 同房同一端口：旧地址两种写法（/project/cops 与 /project/proj:cops）改写成同一个新 UUID 会撞
        // UNIQUE(chat_id, url) ⇒ 迁移应合并成一条（取并集字段）而不是报错。
        store.db
            .prepare(
                'INSERT INTO work_artifacts (id, chat_id, workitem_id, kind, url, label, status, source_message_id, source_entry_seq, created_at, title) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
            )
            .run(
                'art-3',
                'other-room',
                '',
                'service',
                'http://127.0.0.1:2/project/cops',
                '127.0.0.1:2/project/cops',
                'live',
                '',
                null,
                2,
                '旧标题',
            );
        store.db
            .prepare(
                'INSERT INTO work_artifacts (id, chat_id, workitem_id, kind, url, label, status, source_message_id, source_entry_seq, created_at, title) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
            )
            .run(
                'art-4',
                'other-room',
                'req-9',
                'service',
                'http://127.0.0.1:2/project/proj:cops',
                '127.0.0.1:2/project/proj:cops',
                'live',
                '',
                42,
                3,
                '',
            );

        // ── 跑迁移 ─────────────────────────────────────────────────────────
        // 135 发生在 137（workspace → dir 改名）之前：把项目表列名临时还原成当时的样子，
        // 模拟真实顺序（先 135，后 137）。
        store.db.exec('ALTER TABLE work_projects RENAME COLUMN dir TO workspace');
        // 147（WorkItem 改名）在 135 之后：当时 artifacts 的列还叫 requirement_id —— 临时还原再跑
        store.db.exec('ALTER TABLE work_artifacts RENAME COLUMN workitem_id TO requirement_id');
        const rt = runtimeOf(store);
        expect(migration.done(rt)).toBe(false);
        // 135 是历史迁移（写的是 work_tasks 等旧表名）：先摆回 156 形态，跑完再前推到 157
        rewindWorkNaming(store);
        migration.up(rt);
        applyWorkNaming(store);
        store.db.exec('ALTER TABLE work_projects RENAME COLUMN workspace TO dir');
        store.db.exec('ALTER TABLE work_artifacts RENAME COLUMN requirement_id TO workitem_id');
        expect(migration.done(rt)).toBe(true);

        // 新项目 id：UUIDv7；旧行消失；name / dir / createdAt 保留
        expect(store.projectOf('proj:diy')).toBeUndefined();
        expect(store.projectOf('proj:cops')).toBeUndefined();
        const diy = store.listProjects().find((project) => project.name === 'diy');
        const cops = store.listProjects().find((project) => project.name === 'cops');
        expect(diy?.id).toMatch(UUID_V7);
        expect(cops?.id).toMatch(UUID_V7);
        expect(diy?.dir).toBe('~/git/diy/diy');
        expect(diy?.createdAt).toBe(100);
        const diyId = diy!.id;
        const copsId = cops!.id;

        // 域表 / chat_id 各表
        expect(store.workOf('task:t-001')?.projectId).toBe(diyId);
        expect(store.workOf('task:t-002')?.projectId).toBe(copsId);
        expect(
            (store.db.prepare("SELECT domain_id FROM agent_bots WHERE id = 'bot-diy'").get() as { domain_id: string })
                .domain_id,
        ).toBe(diyId);
        expect(countOf(store, "SELECT COUNT(*) AS n FROM chat_entries WHERE chat_id IN ('proj:diy','proj:cops')")).toBe(0);
        expect(countOf(store, 'SELECT COUNT(*) AS n FROM chat_deliveries WHERE chat_id = ?', diyId)).toBe(1);
        expect(countOf(store, 'SELECT COUNT(*) AS n FROM chat_asks WHERE chat_id = ?', diyId)).toBe(1);
        expect(countOf(store, 'SELECT COUNT(*) AS n FROM chat_read WHERE chat_id = ?', diyId)).toBe(1);
        expect(countOf(store, 'SELECT COUNT(*) AS n FROM work_journal WHERE chat_id = ?', diyId)).toBe(1);
        expect(countOf(store, 'SELECT COUNT(*) AS n FROM agent_turns WHERE chat_id = ?', diyId)).toBe(1);

        // FTS 是 contentless（不存 chat_id 副本）：chat_id 改写在源表，FTS 仍按 rowid 对齐、能按源表过滤命中
        expect(countOf(store, 'SELECT COUNT(*) AS n FROM chat_entries WHERE chat_id = ?', diyId)).toBeGreaterThan(0);
        expect(
            countOf(
                store,
                'SELECT COUNT(*) AS n FROM chat_entries_fts WHERE rowid IN (SELECT seq FROM chat_entries WHERE chat_id = ?)',
                diyId,
            ),
        ).toBeGreaterThan(0);
        expect(countOf(store, 'SELECT COUNT(*) AS n FROM chat_entries WHERE chat_id = ?', 'proj:diy')).toBe(0);
        expect(
            countOf(
                store,
                'SELECT COUNT(*) AS n FROM work_journal_fts WHERE rowid IN (SELECT seq FROM work_journal WHERE chat_id = ?)',
                diyId,
            ),
        ).toBe(1);

        // item：链接换成新 uuid；旧项目名是另一个项目前缀的不误伤
        const chatRow = store.db.prepare('SELECT item, search_text FROM chat_entries WHERE seq = ?').get(chatItem.seq) as {
            item: string;
            search_text: string;
        };
        const chatJson = JSON.parse(chatRow.item) as {
            origin: { chatId: string };
            data: { text: string; mentions: Array<{ id: string }> };
        };
        expect(chatJson.data.text).toContain(`[diy](/project/${diyId})`);
        expect(chatJson.data.text).toContain(`/project/${diyId}`);
        // 裸 id 散文（历史原话）不动
        expect(chatJson.data.text).toContain('旧 id proj:diy 是历史');
        expect(chatJson.data.text).toContain('/project/diy-extra');
        // 结构化字段：origin.chatId / mentions 的项目引用换成新 id；任务 mention 不动
        expect(chatJson.origin.chatId).toBe(diyId);
        expect(chatJson.data.mentions[0]?.id).toBe(diyId);
        expect(chatJson.data.mentions[1]?.id).toBe('task:t-001');
        expect(chatRow.search_text).toContain(`/project/${diyId}`);
        expect(chatRow.search_text).not.toContain('](/project/diy)');
        expect(chatRow.search_text).not.toContain('/project/proj:diy');
        // 另一个项目的前缀链接（/project/diy-extra）原样留着
        expect(chatRow.search_text).toContain('/project/diy-extra');

        const toolRow = store.db.prepare('SELECT item FROM chat_entries WHERE seq = ?').get(toolItem.seq) as {
            item: string;
        };
        const toolJson = JSON.parse(toolRow.item) as {
            data: { args: { command: string }; result: string };
        };
        expect(toolJson.data.args.command).toContain(`/project/${diyId}`);
        expect(toolJson.data.result).toContain(`/project/${copsId}`);
        // 历史工具输出里的结构化快照不动（`"projectId":"proj:diy"`）
        expect(toolJson.data.result).toContain('"projectId":"proj:diy"');

        // 产物链接清洗，别的项目链接不动
        const art1 = store.db.prepare("SELECT url, label FROM work_artifacts WHERE id = 'art-1'").get() as {
            url: string;
            label: string;
        };
        expect(art1.url).toBe(`http://127.0.0.1:1/project/${diyId}`);
        expect(art1.label).toBe(`x/project/${diyId}`);
        const art2 = store.db.prepare("SELECT url FROM work_artifacts WHERE id = 'art-2'").get() as { url: string };
        expect(art2.url).toBe('https://x/project/diy-extra');
        const mergedRows = store.db
            .prepare("SELECT id, url, workitem_id, title, source_entry_seq FROM work_artifacts WHERE chat_id = 'other-room' AND url LIKE '%/project/%' ORDER BY id")
            .all() as Array<{
            id: string;
            url: string;
            workitem_id: string;
            title: string;
            source_entry_seq: number | null;
        }>;
        expect(mergedRows.filter((row) => row.url === `http://127.0.0.1:2/project/${copsId}`)).toHaveLength(1);
        expect(mergedRows.find((row) => row.url === `http://127.0.0.1:2/project/${copsId}`)).toMatchObject({
            id: 'art-3',
            workitem_id: 'req-9',
            title: '旧标题',
            source_entry_seq: 42,
        });
        expect(countOf(store, "SELECT COUNT(*) AS n FROM work_artifacts WHERE id = 'art-4'")).toBe(0);

        // ── 幂等：再跑一次不炸、不再改 id ─────────────────────────────────
        const before = store.listProjects().map((project) => project.id).sort();
        store.db.exec('ALTER TABLE work_projects RENAME COLUMN dir TO workspace');
        rewindWorkNaming(store);
        migration.up(rt);
        applyWorkNaming(store);
        store.db.exec('ALTER TABLE work_projects RENAME COLUMN workspace TO dir');
        expect(store.listProjects().map((project) => project.id).sort()).toEqual(before);
        expect(migration.done(rt)).toBe(true);
        store.db.close();
    });
});
