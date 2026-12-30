import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';
import { migrations } from '@diy-agent/migration';
import { type WorkInput, openStore } from '../src/db';
import { TEST_PROJECT_ID, eventsRowCount, openTestStore, seedBot } from './test-store';
import type { Item, Chat } from '@diy-agent/agent';

const chat: Chat = {
    id: 'task-abc',
    type: 'task',
    data: { title: '新任务 2', status: 'open', projectId: TEST_PROJECT_ID, dir: '~/git/diy/diy' },
    botId: 'b1',
};

/** 任务输入的最小合法形状（number / createdAt 交给 store 补） */
function taskInput(id: string, extra: Partial<WorkInput> = {}): WorkInput {
    return {
        id,
        title: id,
        projectId: TEST_PROJECT_ID,
        dir: null,
        status: 'open',
        closedAt: null,
        pinnedAt: null,
        ...extra,
    };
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

/** 128/129/130 的逆操作（测试专用）：把历史检索索引摆回 128 之前（同 migration.test.ts） */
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

/** 116 表名迁移的逆操作（测试专用）：表名 + 索引名改回 116 之前，并抹掉 table-prefix 记账 */
function rollbackTablePrefix(db: DatabaseSync): void {
    // 157 work-naming 的逆操作：列名 / 游标（work_id→task_id、parent_work_id→parent_task_id、scope work→task）
    {
        const hasT = (name: string): boolean =>
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
        const colsT = (table: string): Set<string> =>
            new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
        if (hasT('work_flow_events') && colsT('work_flow_events').has('work_id')) {
            db.exec('ALTER TABLE work_flow_events RENAME COLUMN work_id TO task_id');
        }
        if (hasT('work_delegation_events') && colsT('work_delegation_events').has('parent_work_id')) {
            db.exec('ALTER TABLE work_delegation_events RENAME COLUMN parent_work_id TO parent_task_id');
        }
        if (hasT('work_counters')) {
            db.prepare("UPDATE work_counters SET scope = 'task' WHERE scope = 'work'").run();
        }
    }
    // 147 workitem-rename 的逆操作：先把名字改回 requirement / work_requirements（下面 125/116 的逆操作才认）
    {
        const hasT = (name: string): boolean =>
            db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
        const colsT = (table: string): Set<string> =>
            new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
        if (hasT('work_items') && !hasT('work_requirements')) {
            // 157 逆操作之一：列名先回到 task_id，再按 147 期望的旧形态重排
            if (colsT('work_items').has('work_id') && !colsT('work_items').has('task_id')) {
                db.exec('ALTER TABLE work_items RENAME COLUMN work_id TO task_id');
            }
            db.exec('ALTER TABLE work_items RENAME TO work_requirements');
            if (colsT('work_requirements').has('workitem') && !colsT('work_requirements').has('requirement')) {
                db.exec('ALTER TABLE work_requirements RENAME COLUMN workitem TO requirement');
            }
            db.exec('DROP INDEX IF EXISTS work_items_number');
            db.exec('DROP INDEX IF EXISTS work_items_work');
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
        ['tasks', 'work_works'],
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
        ['tasks_project', 'work_works_project'],
        ['turns_entity', 'agent_turns_chat'],
        ['turns_open_one', 'agent_turns_open_one'],
    ];
    const has = (name: string): boolean =>
        db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
    const colsOf = (table: string): Set<string> =>
        new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));
    db.prepare(
        "DELETE FROM migration_history WHERE id IN ('table-prefix', 'chat-entries-columns', 'chat-column-naming', 'index-and-context-usage', 'requirement-rename', 'history-index', 'history-backfill-index', 'history-backfill-cleanup', 'agent-history-rename', 'drop-requirements-legacy', 'workitem-rename', 'work-naming')",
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

describe('chats 持久化', () => {
    it('置顶时刻进库、能回来（任 = `tasks.pinned_at`，`data.pinnedAt` 只是它的投影）', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(taskInput('t', { pinnedAt: 1_700_000_000_000 }));
        expect(store.workOf('t')?.pinnedAt).toBe(1_700_000_000_000);
    });

    it('取消置顶清成 NULL（不是留个 0），重存后 `data.pinnedAt` 整个消失', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(taskInput('t', { pinnedAt: 1_700_000_000_000 }));
        store.saveWork(taskInput('t', { pinnedAt: null }));
        expect(store.workOf('t')?.pinnedAt).toBeNull();
    });

    it('saveChat（Chat.data 那条路）也带得动置顶 —— UI 走的正是它', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, data: { ...chat.data, pinnedAt: 1_700_000_000_500 } });
        expect(store.workOf('task-abc')?.pinnedAt).toBe(1_700_000_000_500);
        store.saveChat({ ...chat, data: { ...chat.data, pinnedAt: null } });
        expect(store.workOf('task-abc')?.pinnedAt).toBeNull();
    });

    it('批 11 / u43：saveChat(task) 兼容写入 work_works，但 listChats 不再派生 task 房', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        // Work 不在 listChats 里（没有自己的聊天房）；域行照常可读
        expect(store.listChats().filter((item) => item.type === 'task')).toEqual([]);
        const saved = store.workOf(chat.id);
        expect(saved).toMatchObject({ id: chat.id, title: '新任务 2', status: 'open', projectId: TEST_PROJECT_ID });
        // 任务号是 store 分配的
        expect(saved?.number).toBe(1);
    });

    it('成员是实例 id 时，listChats 原样返回它（成员 = domain_id 指向这个房的 bot）', async () => {
        const store = openTestStore(':memory:');
        // project bot 必须绑定目录（迁移 156）：先落项目行（带 dir）
        store.saveChat({ id: 'proj:demo', type: 'project', data: { name: 'demo', dir: '/tmp/demo' }, botId: '' });
        const instanceId = store.ensureBot('project', 'proj:demo');
        // 2026-12-16（#11）：bot id 与领域 id 脱钩 —— 新 bot 拿自己的 UUIDv7，不再是 `proj:demo`
        expect(instanceId).not.toBe('proj:demo');
        expect(instanceId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

        const saved = store.listChats().find((item) => item.id === 'proj:demo');
        expect(saved?.botId).toBe(instanceId);
        // 归属看 `domain_id`：`bots` 那行上有颜色 / 人格 / 模型
        expect(store.listBots().find((row) => row.id === instanceId)?.domainId).toBe('proj:demo');
    });

    it('改名是 upsert，不会多出一行', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        store.saveChat({ ...chat, data: { ...chat.data, title: '改名后' } });
        const works = store.listWorks().filter((item) => item.id === chat.id);
        expect(works).toHaveLength(1);
        expect(works[0]).toMatchObject({ title: '改名后' });
    });

    it('project bot 必须绑定目录（迁移 156）：ensureBot 缺目录报错；改项目目录同步 root_dir', () => {
        const store = openTestStore(':memory:');
        store.saveChat({ id: 'proj:rd', type: 'project', data: { name: 'rd', dir: '/tmp/a' }, botId: '' });
        const botId = store.ensureBot('project', 'proj:rd');
        const rootDirOf = (): string =>
            (store.db.prepare('SELECT root_dir FROM agent_bots WHERE id = ?').get(botId) as { root_dir: string })
                .root_dir;
        expect(rootDirOf()).toBe('/tmp/a');
        // 改项目目录 → project bot 的 root_dir 跟着变
        store.saveChat({ id: 'proj:rd', type: 'project', data: { name: 'rd', dir: '/tmp/b' }, botId });
        expect(rootDirOf()).toBe('/tmp/b');
        expect(store.projectOf('proj:rd')?.dir).toBe('/tmp/b');
        // 项目没 dir → 不能建 project bot
        store.saveProject({ id: 'proj:nodir', name: '无目录', dir: null, createdAt: 1 });
        expect(() => store.ensureBot('project', 'proj:nodir')).toThrow(/必须绑定目录/);
        // 四值之外的 type 不接
        expect(() => store.ensureBot('task', 'task-x')).toThrow(/不支持的 bot 类型/);
    });

    it('Chat.data 里的未知键不再被存回去（core 已无开放袋子）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, data: { ...chat.data, parent: 'task-other', legacy: 'diy1 残留' } });
        const saved = store.workOf(chat.id) as unknown as Record<string, unknown>;
        expect(saved['parent']).toBeUndefined();
        expect(saved['legacy']).toBeUndefined();
    });
});

describe('删除容器', () => {
    it('deleteChat 连带清掉消息 / 日志 / 会话 / 投递（不留孤儿行）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        store.appendItem(chat.id, {
            id: 'msg-1',
            seq: 0,
            turnId: 't1',
            type: 'chat',
            at: Date.now(),
            status: 'done',
            author: { id: 'human:我', name: '我', color: '#000', role: 'human' },
            data: { text: '一句话' },
        });
        // 2026-11-30：房间的会话挂在「它自己的那个 bot」名下 —— 先落归属，否则删房间时无从判断。
        // 2026-12-16（#11）：bot 行按 `domain_id` 归属（bot id 是独立 UUIDv7）
        const botId = store.ensureBot('assistant', chat.id);
        store.sessionJournal(botId).commit({ turn: 1, collapsed: 0, entries: [], logSeqs: {} });
        store.appendBotMessages(botId, 'out', [{ message: { role: 'assistant', content: 'x' } }]);
        store.setDelivery({ chatId: chat.id, messageId: 'msg-1', botId, state: 'delivered' });

        store.deleteChat(chat.id);

        expect(store.workOf(chat.id)).toBeUndefined();
        expect(store.itemsOf(chat.id, 0)).toEqual([]);
        expect(store.chatEntries(chat.id)).toEqual([]);
        expect(store.sessionJournal(botId).load()).toBeUndefined();
        expect(store.botMessagesOf(botId, Number.MAX_SAFE_INTEGER)).toEqual([]);
        expect(store.listDeliveries(chat.id)).toEqual([]);
        expect(store.listBots()).toEqual([]);
    });

    it('软删 bot 之后 listBots 不再返回它（行还在，会话也还在）', async () => {
        /*
         * 2026-12-09：`deleteBotProfile` 随出生模板一起删了 —— 角色这个概念没了。
         * 现在「让一个 bot 消失」只有一种动作：软删（059），行留着、会话留着，
         * 恢复时还能接回历史。
         */
        const store = openTestStore(':memory:');
        seedBot(store, { id: 'b1' });
        seedBot(store, { id: 'b2' });
        store.sessionJournal('b1').commit({ turn: 1, collapsed: 0, entries: [], logSeqs: {} });
        expect(store.softDeleteBot('b1')).toBe(true);
        expect(store.listBots().map((entry) => entry.id)).toEqual(['b2']);
        // 会话不删：恢复之后还要接回它
        expect(store.sessionJournal('b1').load()).toBeDefined();
        expect(store.restoreBot('b1')).toBe(true);
        expect(store.sessionJournal('b1').load()).toBeDefined();
    });
});

/** 角色 fixture：只写和断言有关的字段，别的一律缺省（时间戳给 0 = 最早） */
function _role(id: string, type: string, name: string) {
    return {
        id,
        type,
        name,
        color: '#000',
        instructions: 'p',
        modelKey: 'm' as string | null,
        reasoningEffort: null,
        createdAt: 0,
        updatedAt: 0,
    };
}

describe('草稿', () => {
    it('putDraft → listDrafts 原样读回，重复写是覆盖不是新增', async () => {
        const store = openTestStore(':memory:');
        store.putDraft(chat.id, 'composer', { text: '打到一半' });
        store.putDraft(chat.id, 'composer', { text: '改了一版' });
        expect(store.listDrafts(chat.id)).toEqual([
            { field: 'composer', value: { text: '改了一版' }, updatedAt: expect.any(Number) },
        ]);
    });

    it('空内容 = 删除；显式 deleteDraft 也删', async () => {
        const store = openTestStore(':memory:');
        store.putDraft(chat.id, 'composer', { text: 'x' });
        store.putDraft(chat.id, 'composer', { text: '   ' });
        expect(store.listDrafts(chat.id)).toEqual([]);

        store.putDraft(chat.id, 'composer', { text: 'y' });
        store.deleteDraft(chat.id, 'composer');
        expect(store.listDrafts(chat.id)).toEqual([]);
    });

    it('draftOwnersByKind 只列真正有内容的容器，且把 ask 与输入分开', async () => {
        const store = openTestStore(':memory:');
        store.putDraft('proj:a', 'composer', { text: '没发出去' });
        store.putDraft('proj:b', 'composer', { text: '' });
        store.putDraft('proj:a', 'ask:ask-1', { selected: ['x'] });
        // 提问填了一半：归 ask，不进 input —— 侧栏 ✎ 不为提问亮（卡片本来就在时间线上）
        expect(store.draftOwnersByKind()).toEqual({ input: ['proj:a'], ask: ['proj:a'] });
    });

    it('deleteChat 连带清掉草稿', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        store.putDraft(chat.id, 'composer', { text: 'x' });
        store.deleteChat(chat.id);
        expect(store.listDrafts(chat.id)).toEqual([]);
        expect(store.draftOwnersByKind()).toEqual({ input: [], ask: [] });
    });

    it('pruneAskDrafts 只清「时间线上不再等回答」的旧 ask 草稿', async () => {
        const store = openTestStore(':memory:');
        const old = Date.now() - 60 * 60 * 1000;
        const fresh = Date.now();
        store.putDraft(chat.id, 'ask:gone', { selected: ['a'] });
        store.putDraft(chat.id, 'ask:pending', { selected: ['b'] });
        store.putDraft(chat.id, 'ask:recent', { selected: ['c'] });
        store.putDraft(chat.id, 'composer', { text: '别动我' });
        // 手动回拨时间：真实场景里是"很久没动过"
        store.db.prepare('UPDATE chat_drafts SET updated_at = ? WHERE field = ?').run(old, 'ask:gone');
        store.db.prepare('UPDATE chat_drafts SET updated_at = ? WHERE field = ?').run(old, 'ask:pending');

        // 只保留还在等回答的 ask:pending；ask:recent 太新，这轮不动
        const removed = store.pruneAskDrafts(chat.id, new Set(['pending']), Date.now() - 30 * 60 * 1000);
        expect(removed).toBe(1);
        expect(
            store
                .listDrafts(chat.id)
                .map((draft) => draft.field)
                .sort(),
        ).toEqual(['ask:pending', 'ask:recent', 'composer']);
        expect(fresh).toBeGreaterThan(0);
    });

    it('pruneDraftOwners 按前缀 + 时间清 synthetic scope（不碰真实房间）', async () => {
        const store = openTestStore(':memory:');
        const old = Date.now() - 8 * 24 * 60 * 60 * 1000;
        store.putDraft('dlg:create-task:proj:diy', 'desc', { text: '忘了关的对话框' });
        store.putDraft('dlg:create-task:proj:notes', 'desc', { text: '刚写的' });
        store.putDraft(chat.id, 'composer', { text: '房间草稿' });
        store.db.prepare("UPDATE chat_drafts SET updated_at = ? WHERE owner_id = 'dlg:create-task:proj:diy'").run(old);

        const removed = store.pruneDraftOwners('dlg:', Date.now() - 7 * 24 * 60 * 60 * 1000);
        expect(removed).toBe(1);
        expect(store.draftOwnersByKind().input).toEqual(['dlg:create-task:proj:notes', chat.id]);
    });

    it('deleteChat 连带清掉挂在这个房间后面的对话框草稿', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        store.putDraft('dlg:create-task:' + chat.id, 'desc', { text: '写了一半' });
        store.putDraft('dlg:create-task:proj:other', 'desc', { text: '别人的' });
        store.deleteChat(chat.id);
        expect(store.draftOwnersByKind().input).toEqual(['dlg:create-task:proj:other']);
    });

    it('坏 JSON 行跳过，不影响同房间其他草稿', async () => {
        const store = openTestStore(':memory:');
        store.putDraft(chat.id, 'composer', { text: '好行' });
        store.db
            .prepare('INSERT INTO chat_drafts (owner_id, field, value, updated_at) VALUES (?,?,?,?)')
            .run(chat.id, 'ask:bad', '{不是 json', Date.now());
        expect(store.listDrafts(chat.id).map((draft) => draft.field)).toEqual(['composer']);
    });
});

// 侧栏「最后活动」的数据源：一次聚合查出每个容器的最后一条 item，避免逐房间 N+1。
// 语义边界（刻意如此）：改名字 / 改状态 / 加成员**不**产生 item，也就不算活动。
describe('lastItemAtByChat —— 每个容器的最后活动', () => {
    function msg(id: string, at: number) {
        return {
            id,
            seq: 0,
            turnId: 't1',
            type: 'chat' as const,
            at,
            status: 'done' as const,
            author: { id: 'human:我', name: '我', color: '#000', role: 'human' as const },
            data: { text: id },
        };
    }

    it('取每个容器最大的 at；没聊过的容器不出现在结果里', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('task-a', msg('a1', 1_000));
        store.appendItem('task-a', msg('a2', 3_000));
        store.appendItem('task-b', msg('b1', 2_000));
        expect(store.lastItemAtByChat()).toEqual({ 'task-a': 3_000, 'task-b': 2_000 });
    });

    it('后写的 item 时刻更早也不影响（取 MAX 而不是最后一行）', async () => {
        const store = openTestStore(':memory:');
        store.appendItem('task-a', msg('a1', 9_000));
        store.appendItem('task-a', msg('a2', 1_000));
        expect(store.lastItemAtByChat()).toEqual({ 'task-a': 9_000 });
    });

    it('删掉容器后它的活动也跟着消失', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, id: 'task-a' });
        store.appendItem('task-a', msg('a1', 5_000));
        store.deleteChat('task-a');
        expect(store.lastItemAtByChat()).toEqual({});
    });
});

describe('任务日志（journal）', () => {
    it('append 自增；journalOf 时间正序、limit 取最近 N 条', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        const a = store.appendJournal(chat.id, { kind: 'decision', text: '选了 A' });
        const b = store.appendJournal(chat.id, { kind: 'pitfall', text: 'B 会炸' });
        expect(b.seq).toBeGreaterThan(a.seq);

        const all = store.journalOf(chat.id, 24);
        expect(all.map((entry) => entry.text)).toEqual(['选了 A', 'B 会炸']);

        const last = store.journalOf(chat.id, 1);
        expect(last).toHaveLength(1);
        expect(last[0]!.text).toBe('B 会炸');
    });

    it('journal 落自己的表：kind / text / workitem_id 直接可读，不再写事件（u252）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        store.appendJournal(chat.id, { kind: 'decision', text: '选了 A', workitemId: 'u1' });
        const row = store.db.prepare('SELECT chat_id, kind, text, workitem_id FROM work_journal').get() as Record<
            string,
            unknown
        >;
        expect(row['chat_id']).toBe(chat.id);
        expect(row['kind']).toBe('decision');
        expect(row['text']).toBe('选了 A');
        expect(row['workitem_id']).toBe('u1');
        // 2026-12-12（u252）：日志不再走事件流 —— 事件流里一条都没有（表本身已随迁移 101 删掉）
        expect(eventsRowCount(store)).toBe(0);
    });

    it('删房间连带清掉它名下所有的行（items / journal / asks / deliveries）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        store.appendJournal(chat.id, { kind: 'progress', text: 'x' });
        store.db
            .prepare('INSERT INTO chat_asks (ask_id, chat_id, at, request, state) VALUES (?,?,?,?,?)')
            .run('ask-1', chat.id, 100, JSON.stringify({ questions: [] }), 'pending');
        store.setDelivery({ chatId: chat.id, messageId: 'm-1', botId: 'b1', state: 'failed' });
        store.attachArtifact(chat.id, { url: 'docs/plans/artifact.md' });
        store.db
            .prepare('INSERT INTO chat_entries (chat_id, item, at) VALUES (?,?,?)')
            .run(chat.id, JSON.stringify({ kind: 'chat', at: 1, data: {} }), 1);

        store.deleteChat(chat.id);

        const left = (table: string, key = 'chat_id'): number =>
            Number(
                (
                    store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${key} = ?`).get(chat.id) as {
                        n: number;
                    }
                ).n,
            );
        // 记录表无外键（2026-12-12，u272）：漏一张就是删了房还在库里留下行，自检会报
        expect([
            ['chat_entries', left('chat_entries')],
            ['agent_turns', left('agent_turns')],
            ['chat_asks', left('chat_asks')],
            ['chat_deliveries', left('chat_deliveries')],
            ['work_artifacts', left('work_artifacts')],
        ]).toEqual([
            ['chat_entries', 0],
            ['agent_turns', 0],
            ['chat_asks', 0],
            ['chat_deliveries', 0],
            ['work_artifacts', 0],
        ]);
        expect(store.journalOf(chat.id, 24)).toEqual([]);
    });
});

describe('实体 + 域表', () => {
    it('saveWork 分配递增编号；同一 id 再存仍是原号', async () => {
        const store = openTestStore(':memory:');
        const a = store.saveWork(taskInput('t-a'));
        const b = store.saveWork(taskInput('t-b'));
        expect([a.number, b.number]).toEqual([1, 2]);
        expect(store.saveWork({ ...taskInput('t-a'), title: '改名' }).number).toBe(1);
        expect(store.workOf('t-a')?.title).toBe('改名');
    });

    it('删掉任务后编号不回收（counters 独立于任务行）', async () => {
        const store = openTestStore(':memory:');
        const a = store.saveWork(taskInput('t-a'));
        store.deleteChat(a.id);
        expect(store.saveWork(taskInput('t-b')).number).toBe(2);
    });

    it('身份行与域行 1:1；删实体带走域行，不碰别的实体', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(taskInput('t-a'));
        store.saveProject({ id: 'p-a', name: 'p', dir: null, modelKey: 'm' });
        expect(store.entityOf('t-a')).toMatchObject({ type: 'task' });
        expect(store.entityOf('p-a')).toMatchObject({ type: 'project' });

        store.deleteChat('t-a');
        expect(store.entityOf('t-a')).toBeUndefined();
        expect(store.workOf('t-a')).toBeUndefined();
        expect(store.entityOf('p-a')).toBeDefined();
    });

    it('Chat 只承载 project / task；别的类型要报错（不静默丢数据）', async () => {
        const store = openTestStore(':memory:');
        expect(() => store.saveChat({ ...chat, type: 'stock' })).toThrow(/project \/ task/);
    });

    it('项目只是任务的字段：改项目不动任务的工作目录', async () => {
        const store = openTestStore(':memory:');
        store.saveProject({ id: 'p', name: 'p', dir: '~/a', modelKey: 'm' });
        store.saveWork(taskInput('t', { projectId: 'p', dir: '~/worktree' }));
        store.saveProject({ id: 'p', name: 'p', dir: '~/b', modelKey: 'm' });
        expect(store.workOf('t')?.dir).toBe('~/worktree');
        expect(store.projectOf('p')?.dir).toBe('~/b');
    });

    it('bot id 与领域 id 脱钩（#11）：id 是独立 UUIDv7，归属看 domain_id；实体只有 task / project', async () => {
        const store = openTestStore(':memory:');
        store.saveProject({ id: 'proj:b1', name: 'b1', dir: '/tmp/b1', createdAt: 1 });
        const id = store.ensureBot('project', 'proj:b1');
        // 新 bot 的 id 是自己的 UUIDv7，不再等于领域 id
        expect(id).not.toBe('proj:b1');
        expect(store.entityOf(id)).toBeUndefined();
        expect(store.listBots().find((row) => row.id === id)).toMatchObject({
            id,
            domainType: 'project',
            domainId: 'proj:b1',
        });
        // 域本身（task）还是实体
        store.saveWork(taskInput('task-b1', { projectId: TEST_PROJECT_ID }));
        expect(store.entityOf('task-b1')).toMatchObject({ id: 'task-b1', type: 'task' });
        // 直接塞行的 helper：domain_id 显式给才有归属
        seedBot(store, { id: 'b1', domainId: 'proj:b1' });
        expect(store.listBots().find((row) => row.id === 'b1')?.domainId).toBe('proj:b1');
    });

    it('updated_at 只在内容变了才动（启动时的重复保存不算）', async () => {
        const store = openTestStore(':memory:');
        expect(store.saveWork(taskInput('t', { updatedAt: 1_000 })).updatedAt).toBe(1_000);
        // 同样的内容再存一遍（botOf 每次启动都这么干）：不盖时间
        expect(store.saveWork(taskInput('t', { updatedAt: 2_000 })).updatedAt).toBe(1_000);
        expect(store.saveWork(taskInput('t', { updatedAt: 3_000, title: '改名' })).updatedAt).toBe(3_000);
    });
});

describe('实体关系（替代父子）', () => {
    it('link / linksOf：出边入边都算（不要求手写反向）', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(taskInput('a'));
        store.saveWork(taskInput('b'));
        store.link('a', 'b', 'related');

        expect(store.linksOf('a')).toEqual({ out: [{ from: 'a', to: 'b', kind: 'related' }], in: [] });
        expect(store.linksOf('b')).toEqual({ out: [], in: [{ from: 'a', to: 'b', kind: 'related' }] });
    });

    it('重复建边幂等；unlink 返回是否真删了', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(taskInput('a'));
        store.saveWork(taskInput('b'));
        store.link('a', 'b', 'related');
        store.link('a', 'b', 'related');
        expect(store.linksOf('a').out).toHaveLength(1);

        expect(store.unlink('a', 'b', 'related')).toBe(true);
        expect(store.unlink('a', 'b', 'related')).toBe(false);
    });

    it('kind：core 三种之外必须带插件命名空间', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(taskInput('a'));
        store.saveWork(taskInput('b'));
        expect(() => store.link('a', 'b', 'parent')).toThrow(/kind 不合法/);
        expect(store.link('a', 'b', '@acme/github/implements')).toMatchObject({ kind: '@acme/github/implements' });
    });

    it('自连 / 实体不存在 / blocks 成环都拒绝', async () => {
        const store = openTestStore(':memory:');
        for (const id of ['a', 'b', 'c']) store.saveWork(taskInput(id));

        expect(() => store.link('a', 'a', 'related')).toThrow(/自己/);
        expect(() => store.link('a', 'ghost', 'related')).toThrow(/不存在/);

        store.link('a', 'b', 'blocks');
        store.link('b', 'c', 'blocks');
        expect(() => store.link('c', 'a', 'blocks')).toThrow(/成环/);
        // related 不查环：纯关联允许互相指
        store.link('b', 'a', 'related');
    });

    it('删实体带走它的关系（from / to 两个方向）', async () => {
        const store = openTestStore(':memory:');
        store.saveWork(taskInput('a'));
        store.saveWork(taskInput('b'));
        store.link('a', 'b', 'related');
        store.deleteChat('a');
        expect(store.linksOf('b')).toEqual({ out: [], in: [] });
    });
});

describe('提问（asks）持久化', () => {
    const askOf = (askId: string, at: number) => ({
        askId,
        questions: [{ id: 'q1', question: '选哪个？', kind: 'choice' as const }],
        at,
    });

    it('putAsk → asksOf 原样读回；收尾后状态与答案都在', async () => {
        const store = openTestStore(':memory:');
        // 提问要挂在实体上（`events.subject` 有外键）—— 真实场景里房间必然是实体
        store.saveChat({ ...chat, botId: '' });
        const request = askOf('ask-1', 100);
        store.putAsk({ askId: 'ask-1', entityId: chat.id, at: 100, request, state: 'pending' });
        expect(store.asksOf(chat.id)).toEqual([
            { askId: 'ask-1', entityId: chat.id, at: 100, request, state: 'pending' },
        ]);

        const answer = { answers: [{ id: 'q1', values: ['a'] }] };
        store.putAsk({
            askId: 'ask-1',
            entityId: chat.id,
            at: 100,
            request,
            state: 'answered',
            answer,
            settledAt: 200,
        });
        expect(store.asksOf(chat.id)[0]).toMatchObject({ state: 'answered', answer, settledAt: 200 });
    });

    it('投递只把**异常终态**落成事件（成功的那几步是投递自己的账）', async () => {
        /*
         * 2026-12-10 用户裁：「投递 session 的意思就是持久化参与会话，你只是个中间状态，
         * 为啥要参与会话的持久事件」—— 判据是「需不需要投递到会话」，不是「是不是临时态」。
         * 所以 queued / working / delivered 不落事件，表里照记。
         */
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, botId: '' });
        const base = { chatId: chat.id, messageId: 'msg-1', botId: 'chat:1' };

        store.setDelivery({ ...base, state: 'pending', text: '你好', mode: 'human', turn: 1, turnId: 'turn-1' });
        store.setDelivery({ ...base, state: 'working' });
        store.setDelivery({ ...base, state: 'delivered' });

        // 事件流一条都没有（u271 起表也没了）；但表里那几步照旧记着（它自己的账）：
        expect(eventsRowCount(store)).toBe(0);
        expect(store.listDeliveries(chat.id).map((row) => row.state)).toEqual(['delivered']);
    });

    /*
     * 2026-12-12（u254）：投递终态**不再落事件** —— `deliveries.state` 就是真源，
     * 侧栏的「未送达」也读它（事件那份既没人读、又要在每次推进时判 `readEntity`）。
     * 所以这两条用例改成断言「表里是什么」，顺带钉住事件流不再长行。
     */
    it('坏掉的那条落进 deliveries（state = failed），不再落事件', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, botId: '' });
        store.setDelivery({ chatId: chat.id, messageId: 'msg-2', botId: 'chat:1', state: 'failed' });

        expect(store.listDeliveries(chat.id)).toMatchObject([{ messageId: 'msg-2', botId: 'chat:1', state: 'failed' }]);
        expect(eventsRowCount(store)).toBe(0);
    });

    it('撤回（cancelled）同样是终态：进 deliveries，不进事件流', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, botId: '' });
        store.setDelivery({ chatId: chat.id, messageId: 'msg-3', botId: 'chat:1', state: 'cancelled' });
        expect(store.listDeliveries(chat.id)).toMatchObject([{ messageId: 'msg-3', state: 'cancelled' }]);
        expect(eventsRowCount(store)).toBe(0);
    });

    it('提问只写状态表：每次转换都更新同一行，events 里没有 ask.*（2026-12-11 反向改回）', async () => {
        /*
         * u233 曾经把提问合进 `ask.*` 事件流（「少一张表」）；2026-12-11 用户定了新口径：
         * **只存 UI 要的，页面要的是状态** —— 提问卡片要回答的只有「这张卡现在怎么样」。
         * 所以回到表：UPSERT 同一行，读完就是答案。
         */
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, botId: '' });
        const request = askOf('ask-1', 100);

        store.putAsk({ askId: 'ask-1', entityId: chat.id, at: 100, request, state: 'pending' });
        store.putAsk({
            askId: 'ask-1',
            entityId: chat.id,
            at: 100,
            request,
            state: 'answered',
            answer: { answers: [{ id: 'q1', values: ['a'] }] },
            settledAt: 200,
        });

        const row = store.db
            .prepare('SELECT ask_id, at, state, answer, settled_at FROM chat_asks WHERE chat_id = ?')
            .all(chat.id) as Array<{ ask_id: string; at: number; state: string; answer: string; settled_at: number }>;
        // 同一 askId 只有一行（UPSERT），结论都在这行上
        expect(row).toHaveLength(1);
        expect(row[0]).toMatchObject({ ask_id: 'ask-1', state: 'answered', settled_at: 200 });
        expect(JSON.parse(row[0]!.answer)).toEqual({ answers: [{ id: 'q1', values: ['a'] }] });

        // 事件流里一条都没有（u271 起表也删了）—— 这就是「不重放」口径
        expect(eventsRowCount(store)).toBe(0);
    });

    it('作废也写进表，且带着「为什么」（撤回 vs 过期分得清）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, botId: '' });
        const request = askOf('ask-2', 100);
        store.putAsk({ askId: 'ask-2', entityId: chat.id, at: 100, request, state: 'pending' });
        store.putAsk({
            askId: 'ask-2',
            entityId: chat.id,
            at: 100,
            request,
            state: 'expired',
            reason: '被新提问顶掉',
            settledAt: 300,
        });

        const row = store.db
            .prepare('SELECT state, reason, settled_at FROM chat_asks WHERE chat_id = ? AND ask_id = ?')
            .get(chat.id, 'ask-2') as { state: string; reason: string; settled_at: number } | undefined;
        expect(row).toBeDefined();
        // expired 与 cancelled 是两种终态（界面文案与动作都不一样）—— 表里存的就是这个区分
        expect(row).toMatchObject({ state: 'expired', reason: '被新提问顶掉', settled_at: 300 });
    });

    it('双写不改表的真源地位：asksOf 读回来跟以前一模一样', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, botId: '' });
        const request = askOf('ask-3', 100);
        store.putAsk({ askId: 'ask-3', entityId: chat.id, at: 100, request, state: 'pending' });
        expect(store.asksOf(chat.id)).toEqual([
            { askId: 'ask-3', entityId: chat.id, at: 100, request, state: 'pending' },
        ]);
    });

    it('asksOf 直接读表；表在（不再是「事件流是唯一真源」那套）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, botId: '' });
        const request = askOf('ask-1', 100);

        store.putAsk({ askId: 'ask-1', entityId: chat.id, at: 100, request, state: 'pending' });
        expect(store.asksOf(chat.id)).toEqual([
            { askId: 'ask-1', entityId: chat.id, at: 100, request, state: 'pending' },
        ]);
        expect(
            store.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='chat_asks'").get(),
        ).toBeDefined();

        store.putAsk({
            askId: 'ask-1',
            entityId: chat.id,
            at: 100,
            request,
            state: 'answered',
            answer: { answers: [{ id: 'q1', values: ['a'] }] },
            settledAt: 200,
        });
        expect(store.asksOf(chat.id)[0]).toMatchObject({
            state: 'answered',
            answer: { answers: [{ id: 'q1', values: ['a'] }] },
            settledAt: 200,
        });
    });

    it('派生读得清 expired 与 cancelled（不读 data.state 会把过期当撤回）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, botId: '' });
        for (const [id, state] of [
            ['a-exp', 'expired'],
            ['a-can', 'cancelled'],
        ] as const) {
            store.putAsk({
                askId: id,
                entityId: chat.id,
                at: 10,
                request: askOf(id, 10),
                state: 'pending',
            });
            store.putAsk({
                askId: id,
                entityId: chat.id,
                at: 10,
                request: askOf(id, 10),
                state,
                reason: state === 'expired' ? '被新提问顶掉' : '人撤回了',
                settledAt: 20,
            });
        }
        const byId = new Map(store.asksOf(chat.id).map((record) => [record.askId, record]));
        expect(byId.get('a-exp')?.state).toBe('expired');
        expect(byId.get('a-can')?.state).toBe('cancelled');
        expect(byId.get('a-exp')?.reason).toBe('被新提问顶掉');
    });

    it('已收尾只留最近 50 条：读时截断，不是删数据', async () => {
        const store = openTestStore(':memory:');
        store.saveChat({ ...chat, botId: '' });
        for (let index = 0; index < 55; index += 1) {
            const id = `done-${index}`;
            store.putAsk({ askId: id, entityId: chat.id, at: index, request: askOf(id, index), state: 'pending' });
            store.putAsk({
                askId: id,
                entityId: chat.id,
                at: index,
                request: askOf(id, index),
                state: 'answered',
                settledAt: index,
            });
        }
        store.putAsk({ askId: 'live', entityId: chat.id, at: 999, request: askOf('live', 999), state: 'pending' });

        const shown = store.asksOf(chat.id);
        // 50 条已收尾 + 1 条 pending
        expect(shown).toHaveLength(51);
        expect(shown.some((record) => record.askId === 'live')).toBe(true);
        // 但行一条没删 —— 这就是「读时截断」的收益（旧实现是真删，删了就找不回来）
        const rows = store.db.prepare('SELECT COUNT(*) AS n FROM chat_asks WHERE chat_id = ?').get(chat.id) as {
            n: number;
        };
        expect(Number(rows.n)).toBe(56);
    });

    it('删房间连带清掉提问', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        store.putAsk({ askId: 'ask-1', entityId: chat.id, at: 1, request: askOf('ask-1', 1), state: 'pending' });
        store.deleteChat(chat.id);
        expect(store.asksOf(chat.id)).toEqual([]);
    });
});

describe('workitem（WorkItem账本树的节点）', () => {
    it('表里没有 title / body 两列（2026-12-10 用户：「都删除了吧，不用兼容」）', async () => {
        const store = openTestStore(':memory:');
        const columns = (store.db.prepare('PRAGMA table_info(work_items)').all() as Array<{ name: string }>).map(
            (row) => row.name,
        );
        expect(columns).not.toContain('title');
        expect(columns).not.toContain('body');
        /*
         * 2026-12-13（u14）：8 个退役列也删了 —— 迁移 108 先在 task_units_legacy 留档再 DROP。
         * 留档表在，最终 schema 里没有它们。
         */
        for (const dead of ['parent_id', 'kind', 'accept', 'plan', 'todos', 'review_notes', 'owner', 'batch']) {
            expect(columns).not.toContain(dead);
        }
        // 真源还在，且写进去读得出来
        const saved = store.saveWorkItem({ workId: 't1', workitem: '要成什么', status: 'open' });
        expect(store.workItemOf('t1', saved.id)).toMatchObject({ workitem: '要成什么' });
    });

    const add = (store: ReturnType<typeof openStore>, workId: string, workitem: string) =>
        store.saveWorkItem({ workId, workitem, status: 'open' });

    it('新 workitem 分配 u1 / u2…（task 内递增，删掉的号不回收）', async () => {
        const store = openTestStore(':memory:');
        expect(add(store, 't1', 'a').id).toBe('u1');
        expect(add(store, 't1', 'b').id).toBe('u2');
        expect(store.removeWorkItem('t1', 'u2')).toBe(true);
        // 删了 u2，下一个还是 u3 —— 聊天里引用过的号永远对得上
        expect(add(store, 't1', 'c').id).toBe('u3');
        expect(add(store, 't2', '别的任务').id).toBe('u1');
    });

    it('listWorkItems 按创建序；更新保留 seq / createdAt 与 id', async () => {
        const store = openTestStore(':memory:');
        const first = add(store, 't1', 'a');
        add(store, 't1', 'b');
        const updated = store.saveWorkItem({
            workId: 't1',
            id: first.id,
            workitem: 'a2',
            plan: '说明',
            status: 'closed',
        });
        expect(updated.id).toBe('u1');
        expect(updated.seq).toBe(first.seq);
        expect(updated.createdAt).toBe(first.createdAt);
        expect(store.listWorkItems('t1').map((workitem) => workitem.workitem)).toEqual(['a2', 'b']);
        expect(store.workItemOf('t1', 'u1')?.status).toBe('closed');
    });

    it('老库里的退役列：迁移 108 先把它们留档再删列（u14）；留档表后来由 132 删除', async () => {
        /*
         * 2026-12-13：`task_units` 的 plan / todos / accept / review_notes / owner / batch /
         * parent_id / kind 八列退役 —— 但里面有真数据（lab plan 639 行、生产 706 行），
         * 所以迁移 108 的做法是「先拷进留档表，再 DROP」，不是直接删。
         *
         * 这里造的是「已经升到最新、但退役列还在」的库（真实情况：老库开一次就长这样），
         * 重开一次应当触发 108。
         */
        const file = join(mkdtempSync(join(tmpdir(), 'diy-deadcols-')), 'diy.db');
        const first = openTestStore(file);
        first.saveChat(chat);
        const saved = first.saveWorkItem({ workId: chat.id, workitem: '导出可用', status: 'open' });
        // 手动把退役列加回来并填值（模拟老库）
        for (const column of ['parent_id', 'kind', 'accept', 'plan', 'todos', 'review_notes', 'owner', 'batch']) {
            first.db.exec(`ALTER TABLE work_items ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
        }
        first.db
            .prepare(
                `UPDATE work_items SET accept = '点一下落文件', plan = '先读再写',
                 todos = '[{"id":"c1","text":"跑一遍","done":true}]', owner = 'bot:a',
                 kind = 'need', batch = '旧标签', review_notes = '[]' WHERE id = ?`,
            )
            .run(saved.id);
        // 模拟「还没跑过 108」的老账本：把表名摆回 116 之前（迁移 108 写的是旧名 task_units），
        // 抹掉 108 的记账，重开时才会真的执行（然后 116 再把表名改回来）
        rollbackTablePrefix(first.db);
        first.db.prepare("DELETE FROM schema_migrations WHERE id = 'drop-unit-dead-columns'").run();
        // 重开 ⇒ 迁移 108：留档 + 删列（108 的 up 直接在这里跑，因为重开走到 132 时留档表会被 DROP）
        const firstMigration = migrations.find((item) => item.id === 'drop-unit-dead-columns');
        expect(firstMigration).toBeDefined();
        firstMigration?.up({
            db: first.db,
            transaction: <T>(fn: () => T): T => fn(),
            hasTable: (name: string): boolean =>
                first.db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name = ?").get(name) !==
                undefined,
            columns: (table: string): Set<string> =>
                new Set(
                    (first.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
                        (r) => r.name,
                    ),
                ),
            log: () => undefined,
        } as never);
        // 108 留下的是旧表名留档 task_units_legacy（125 才改名为 task_requirements_legacy）
        const kept = first.db
            .prepare('SELECT requirement, plan, accept, todos, owner, batch FROM task_units_legacy WHERE id = ?')
            .get(saved.id) as Record<string, unknown> | undefined;
        expect(kept?.requirement).toBe('导出可用');
        expect(kept?.plan).toBe('先读再写');
        expect(kept?.accept).toBe('点一下落文件');
        expect(String(kept?.todos)).toContain('跑一遍');
        expect(kept?.owner).toBe('bot:a');
        expect(kept?.batch).toBe('旧标签');
        first.db.close();

        const store = openTestStore(file);
        try {
            const columns = (
                store.db.prepare('PRAGMA table_info(work_items)').all() as Array<{ name: string }>
            ).map((row) => row.name);
            for (const dead of ['parent_id', 'kind', 'accept', 'plan', 'todos', 'review_notes', 'owner', 'batch']) {
                expect(columns).not.toContain(dead);
            }
            // 132 删掉留档表（留档使命结束）
            expect(
                store.db
                    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%requirements_legacy'")
                    .get(),
            ).toBeUndefined();
            // 删列之后照常写
            const again = store.saveWorkItem({
                workId: chat.id,
                id: saved.id,
                workitem: '换了说法',
                status: 'open',
            });
            expect(again.workitem).toBe('换了说法');
        } finally {
            store.db.close();
        }
    });

    it('journalOf：未知 kind 归位成 progress（一条脏数据不该崩掉整轮上下文）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        // 2026-11-27 实测：lab 里 bot 把步骤写成 kind: "step" → context 的枚举校验
        // 直接 ZodError、启动即挂。脏数据归位，原文保留。
        // appendJournal 只会写合法 kind，所以这条脏数据直接从表里造（2026-12-12，u252：
        // 日志已是 `journal` 表，「老名字兼容」也不再需要 —— 迁移 094 把旧名行统一搬过表）
        store.db
            .prepare('INSERT INTO work_journal (chat_id, at, kind, text, workitem_id) VALUES (?,?,?,?,?)')
            .run(chat.id, Date.now(), 'step', '读现有的表渲染路径', 'cells');
        const entries = store.journalOf(chat.id, 10);
        expect(entries.at(-1)?.kind).toBe('progress');
        expect(entries.at(-1)?.text).toBe('读现有的表渲染路径');
        expect(entries.at(-1)?.workitemId).toBe('cells');
    });

    it('itemsByIds：按条目 id 批量取（跨房间也认），未知 id 静默缺席', async () => {
        const store = openTestStore(':memory:');
        const r1: Chat = { ...chat, id: 'r1' };
        const r2: Chat = { ...chat, id: 'r2' };
        store.saveChat(r1);
        store.saveChat(r2);
        const chatItem = (id: string): Item => ({
            id,
            seq: 0,
            turn: 1,
            turnId: 't1',
            type: 'chat',
            at: 1,
            status: 'done',
            author: { id: 'human:我', name: '我', color: '#000', role: 'human' },
            data: { text: id },
        });
        const a = store.appendItem(r1.id, chatItem('u-a'));
        const b = store.appendItem(r2.id, chatItem('u-b'));
        const got = store.itemsByIds([a.id, b.id, 'u-gone']);
        expect(got.map((item) => item.id).sort()).toEqual([a.id, b.id].sort());
        // 去重与空集：不去重会白读一遍；空集不该拼出 `IN ()`
        expect(store.itemsByIds([a.id, a.id]).length).toBe(1);
        expect(store.itemsByIds([])).toEqual([]);
        expect(store.itemsByIds(['', ''])).toEqual([]);
    });

    it('itemsByIds 走表达式索引，不是全表扫（真库 4.4 万行：0.9s → 0.01s）', async () => {
        const store = openTestStore(':memory:');
        // 判据只看查询计划：`SEARCH ... USING INDEX items_item_id` = 索引寻址；
        // `SCAN entity_items` = 又退回全表扫（这条断言就是防回退）。
        const plan = (
            store.db
                .prepare('EXPLAIN QUERY PLAN SELECT seq, item FROM chat_entries WHERE item_id IN (?)')
                .all('u-1') as Array<{ detail: string }>
        )
            .map((row) => row.detail)
            .join('\n');
        expect(plan).toContain('chat_entries_item_id');
        expect(plan).not.toMatch(/^SCAN chat_entries$/m);
    });

    it('source（来自哪句人话）落库；缺省空串，更新时不会被抹掉', async () => {
        const store = openTestStore(':memory:');
        const workitem = store.saveWorkItem({
            workId: 't1',
            workitem: '导出可用',
            status: 'open',
            source: 'u-mwwtvgiy-1',
        });
        expect(workitem.source).toBe('u-mwwtvgiy-1');
        // 不带 source 的更新（改状态）不能让来源丢掉
        const closed = store.saveWorkItem({
            workId: 't1',
            id: workitem.id,
            workitem: workitem.workitem,
            status: 'closed',
        });
        expect(closed.source).toBe('u-mwwtvgiy-1');
        // 没有来源的条目（老数据 / 非人类触发）一律空串，别编
        const bare = store.saveWorkItem({ workId: 't1', workitem: 'b', status: 'open' });
        expect(bare.source).toBe('');
    });

    it('显式 id 但不存在 → 抛（新号只能由 counters 发）', async () => {
        const store = openTestStore(':memory:');
        expect(() => store.saveWorkItem({ workId: 't1', id: 'u9', workitem: 'x', status: 'open' })).toThrow(
            /不存在/,
        );
    });

    it('换字段不换身份：改 workitem / status 之后 id、seq、createdAt 都不动', async () => {
        // 2026-12-09 一级账本之后没有「换挂点」这回事了（parent 退役），
        // 但「搬动不是新建」这条判据还在别的形态上：改字段不该让条目换号。
        const store = openTestStore(':memory:');
        const first = add(store, 't1', 'a');
        const updated = store.saveWorkItem({ workId: 't1', id: first.id, workitem: 'a2', status: 'closed' });
        expect(updated.id).toBe('u1');
        expect(updated.number).toBe(first.number);
        expect(updated.seq).toBe(first.seq);
        expect(updated.createdAt).toBe(first.createdAt);
        expect(updated.status).toBe('closed');
        // 删得幂等
        expect(store.removeWorkItem('t1', first.id)).toBe(true);
        expect(store.removeWorkItem('t1', first.id)).toBe(false);
    });

    it('deleteChat 连带清掉节点 / 发号游标（workitem 没有外键可跟，没人替它清）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        add(store, chat.id, 'a');
        const b = add(store, chat.id, 'b').id;
        store.saveWorkItem({ workId: chat.id, id: b, workitem: 'b', status: 'open' });

        store.deleteChat(chat.id);

        expect(store.listWorkItems(chat.id)).toEqual([]);
        // 游标一起清：「号不回收」说的是同一个任务内；任务本身没了就没有「同任务内」了
        store.saveChat(chat);
        expect(add(store, chat.id, 'c').id).toBe('u1');
    });
});

describe('撤掉中断事实（deleteInterruptedFacts）', () => {
    // 只撤「那一轮、那个 bot」的：turnId 是房间级的，@all 时两个 bot 共享一个 turnId
    it('按 turnId + botId 精确删，不误伤同轮的别人、也不误伤别的轮', async () => {
        const store = openTestStore(':memory:');
        const notice = (idi: string, turnId: string, botId: string) =>
            store.appendItem(chat.id, {
                id: idi,
                seq: 0,
                turnId,
                type: 'notice',
                at: 1,
                status: 'done',
                data: { text: '没跑完', kind: 'interrupted', botId },
            });
        notice('n-a3', 't3', 'chat:1');
        notice('n-b3', 't3', 'bot:b');
        notice('n-a4', 't4', 'chat:1');

        expect(store.deleteInterruptedFacts(chat.id, 't3', 'chat:1')).toBe(1);
        const left = store.itemsOf(chat.id, 0).map((item) => item.id);
        expect(left.sort()).toEqual(['n-a4', 'n-b3']);
        // 幂等：撤第二次是 0 条
        expect(store.deleteInterruptedFacts(chat.id, 't3', 'chat:1')).toBe(0);
    });
});

describe('分组查询走表达式索引', () => {
    // 守的是「别把索引删了、或改得对不上查询」：没有它们就是逐行 json_extract 全表扫，
    // 真实库 2.7 万行 / 118MB 实测 8.4s 与 3.5s；有索引是 25ms 与 54ms（见建表处的注释）。
    // 下面两条 SQL 是 db.ts 里 lastItemPerBot / lastFactPerTurn 的逐字副本 ——
    // 实现里的 SQL 改了这里要同步，否则断言会变成假绿。
    const LAST_ITEM_PER_BOT =
        'SELECT chat_id, MAX(seq) AS seq, item FROM chat_entries WHERE author_id IS NOT NULL GROUP BY chat_id, author_id';
    const LAST_FACT_PER_TURN =
        "SELECT chat_id, COALESCE(json_extract(item, '$.data.botId'), turn_id) AS owner, MAX(seq) AS seq, item FROM chat_entries WHERE author_id IS NULL AND type IN ('notice','error') GROUP BY chat_id, COALESCE(json_extract(item, '$.data.botId'), turn_id)";

    /** 查询计划里命中了哪条索引（全表扫的 detail 里不会出现索引名） */
    const planOf = (store: ReturnType<typeof openStore>, sql: string): string =>
        (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<Record<string, unknown>>)
            .map((row) => String(row['detail']))
            .join(' | ');

    it('lastItemPerBot 走 chat_entries_author_seq', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(chat.id, {
            id: 'm1',
            seq: 0,
            turnId: 't1',
            type: 'chat',
            at: 1,
            status: 'done',
            author: { id: 'bot:1', name: 'b', color: '#000', role: 'bot' },
            data: { text: 'hi' },
        });
        expect(planOf(store, LAST_ITEM_PER_BOT)).toContain('chat_entries_author_seq');
    });

    const DELETE_INTERRUPTED =
        "DELETE FROM chat_entries WHERE chat_id = ? AND json_extract(item, '$.data.kind') = 'interrupted' AND turn_id = ? AND json_extract(item, '$.data.botId') = ?";

    it('lastFactPerTurn 走 chat_entries_fact_owner_seq', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(chat.id, {
            id: 'n1',
            seq: 0,
            turnId: 't1',
            type: 'notice',
            at: 1,
            status: 'done',
            data: { text: '没跑完', kind: 'interrupted', botId: 'bot:1' },
        });
        expect(planOf(store, LAST_FACT_PER_TURN)).toContain('chat_entries_fact_owner_seq');
    });

    // 两条调用点（重启时不报误报、续跑收尾时撤掉旧误报）都在启动 / 每轮收尾的路径上，
    // 全表扫 118MB 的 json 会让它们变成肉眼可见的卡顿；命中部分索引时表里只有个位数的行。
    it('deleteInterruptedFacts 走 chat_entries_interrupted', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(chat.id, {
            id: 'n1',
            seq: 0,
            turnId: 't1',
            type: 'notice',
            at: 1,
            status: 'done',
            data: { text: '没跑完', kind: 'interrupted', botId: 'bot:1' },
        });
        expect(planOf(store, DELETE_INTERRUPTED)).toContain('chat_entries_interrupted');
    });
});

describe('未读水位（entity_read，原 room_read）', () => {
    const chatItem = (id: string, role: 'human' | 'bot'): Item => ({
        id,
        seq: 0,
        turn: 1,
        turnId: 't1',
        at: Date.now(),
        status: 'done',
        author: { id: role === 'human' ? 'u1' : 'b1', name: role, color: '#fff', role },
        type: 'chat',
        data: { text: id },
    });
    /** 轮级事实：没有 author —— 它正是“有结果了”的信号，要算未读 */
    const notice = (id: string): Item => ({
        id,
        seq: 0,
        turnId: 't1',
        at: Date.now(),
        status: 'done',
        type: 'notice',
        data: { text: '这一轮被截断了', kind: 'max-tokens' },
    });

    it('没有水位记录的房间算 0（历史不算未读，否则老房间一上来就 99+）', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(chat.id, chatItem('b1', 'bot'));
        store.appendItem(chat.id, chatItem('b2', 'bot'));
        // 从没打开过 = 从现在开始算（不是“全未读”）
        expect(store.unreadByChat()).toEqual({});
        // 打开一次（落地水位）之后到来的才算
        store.markRead(chat.id);
        store.appendItem(chat.id, chatItem('b3', 'bot'));
        expect(store.unreadByChat()).toEqual({ [chat.id]: 1 });
    });

    it('未读只数**结论**（bot 的发言）：我自己说的、工具步骤、轮级事实都不算', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(chat.id, chatItem('b0', 'bot'));
        store.markRead(chat.id); // 先把历史推平，只看之后的
        store.appendItem(chat.id, chatItem('h1', 'human')); // 我发的 → 不算
        store.appendItem(chat.id, chatItem('b1', 'bot')); // 结论 → 算
        store.appendItem(chat.id, notice('n1')); // 轮级事实 → 不算（是“过程”）
        store.appendItem(chat.id, {
            id: 't1',
            seq: 0,
            turn: 1,
            turnId: 't1',
            at: Date.now(),
            status: 'done',
            author: { id: 'b1', name: 'b', color: '#fff', role: 'bot' },
            type: 'tool',
            data: { name: 'bash' },
        }); // 工具步骤 → 不算（一个 turn 会几十条，按它数会炸到几千）
        expect(store.unreadByChat()).toEqual({ [chat.id]: 1 });
    });

    it('markRead 不传 seq = 推到最后一条，清零', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(chat.id, chatItem('b1', 'bot'));
        store.markRead(chat.id);
        expect(store.unreadByChat()).toEqual({});
        expect(store.readSeqOf(chat.id)).toBe(store.maxSeqOf(chat.id));
    });

    it('只前进不后退：迟到的旧上报不能把水位拉回去', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(chat.id, chatItem('b1', 'bot'));
        const first = store.maxSeqOf(chat.id)!;
        store.markRead(chat.id, first);
        store.markRead(chat.id, 1); // 旧客户端 / 迟到的上报
        expect(store.readSeqOf(chat.id)).toBe(first);
    });

    it('读到某一条为止：之后的还算未读', async () => {
        const store = openTestStore(':memory:');
        const a = store.appendItem(chat.id, chatItem('b1', 'bot'));
        store.markRead(chat.id, a.seq);
        store.appendItem(chat.id, chatItem('b2', 'bot'));
        expect(store.unreadByChat()).toEqual({ [chat.id]: 1 });
    });
});

describe('lastItemsOf / countItemsOf —— 历史分页', () => {
    // 2026-11-26：`chat.history` 一次回包 5.7 MB（6000+ 条），前端 parse + 渲染 2~5 秒。
    // 展示层默认只要最近一截 —— 这两个方法就是那一截的来源。
    const botChat = (id: string): Item => ({
        id,
        seq: 0,
        turn: 1,
        turnId: 't1',
        at: Date.now(),
        status: 'done',
        author: { id: 'bot:1', name: 'b', color: '#fff', role: 'bot' },
        type: 'chat',
        data: { text: id },
    });

    it('取最后 n 条（仍按 seq 升序），count 是全量条数', async () => {
        const store = openTestStore(':memory:');
        for (let i = 1; i <= 10; i += 1) store.appendItem(chat.id, botChat(`m${i}`));
        expect(store.countItemsOf(chat.id)).toBe(10);
        const tail = store.lastItemsOf(chat.id, 3);
        expect(tail.length).toBe(3);
        // 升序（时间线顺序），且最后一条就是房间最新那条
        expect(tail.map((item) => item.seq)).toEqual(tail.map((item) => item.seq).sort((a, b) => a - b));
        expect(tail[tail.length - 1]?.seq).toBe(store.seqOf(chat.id));
    });

    it('n 大于总条数时给全部（不报错、不重复）', async () => {
        const store = openTestStore(':memory:');
        store.appendItem(chat.id, botChat('m1'));
        store.appendItem(chat.id, botChat('m2'));
        expect(store.lastItemsOf(chat.id, 50).length).toBe(2);
    });
});

describe('投递自带正文 + 保留策略（2026-11-28）', () => {
    it('正文跟着投递走：pendingDeliveries 拿得到，不必回 items 查', async () => {
        const store = openTestStore(':memory:');
        store.setDelivery({
            chatId: 'r1',
            messageId: 'm1',
            botId: 'b1',
            state: 'pending',
            text: '这句要送到',
        });
        // 库里**不放任何 item**：正文必须来自投递行本身
        expect(store.itemsOf('r1', 0)).toEqual([]);
        expect(store.pendingDeliveries('r1')[0]?.text).toBe('这句要送到');
    });

    it('老行兜底不覆盖新正文：第二次写不带 text 时保留原来的', async () => {
        const store = openTestStore(':memory:');
        store.setDelivery({ chatId: 'r1', messageId: 'm1', botId: 'b1', state: 'pending', text: '原文' });
        store.setDelivery({ chatId: 'r1', messageId: 'm1', botId: 'b1', state: 'working' });
        expect(store.pendingDeliveries('r1')[0]?.text).toBe('原文');
    });

    it('清理只动终态：过期的清正文留元数据，更早的整行删，待投递一条不动', async () => {
        const store = openTestStore(':memory:');
        const now = Date.now();
        const day = 24 * 60 * 60 * 1000;
        const put = (messageId: string, state: 'pending' | 'working' | 'delivered' | 'failed' | 'cancelled') =>
            store.setDelivery({ chatId: 'r1', messageId, botId: 'b1', state, text: `${messageId} 的正文` });
        put('old-delivered', 'delivered');
        put('old-cancelled', 'cancelled');
        put('old-pending', 'pending');
        put('old-working', 'working');

        // 把两条终态行的时间往前拨 10 天（清正文档），pending/working 也拨（必须不受影响）
        const raw = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } })
            .db;
        raw.prepare(
            "UPDATE chat_deliveries SET updated_at = ? WHERE state IN ('delivered','cancelled','pending','working')",
        ).run(now - 10 * day);

        const { cleared, dropped } = store.pruneDeliveries({
            clearTextBefore: now - 7 * day,
            dropBefore: now - 30 * day,
        });
        expect(cleared).toBe(2);
        expect(dropped).toBe(0);

        const rows = store.listDeliveries('r1');
        // 终态行还在（元数据保留），只是正文被清
        expect(rows.filter((row) => row.state === 'delivered' || row.state === 'cancelled')).toHaveLength(2);
        expect(store.pendingDeliveries('r1').map((row) => row.text)).toEqual([
            'old-pending 的正文',
            'old-working 的正文',
        ]);

        // 再往前拨到 40 天：整行删
        raw.prepare("UPDATE chat_deliveries SET updated_at = ? WHERE state IN ('delivered','cancelled')").run(
            now - 40 * day,
        );
        const second = store.pruneDeliveries({ clearTextBefore: now - 7 * day, dropBefore: now - 30 * day });
        expect(second.dropped).toBe(2);
        // 未完成的还在
        expect(store.pendingDeliveries('r1')).toHaveLength(2);
    });
});

describe('会话增量日志（sessionJournal）', () => {
    it('有数据根 ⇒ 按 chat+bot 落 jsonl；另一个进程打开能读回未收尾的轮', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'diy-journal-'));
        try {
            const store = openTestStore(join(dir, 'diy.db'));
            const journal = store.sessionJournal('bot:1');
            expect(journal).toBeDefined();
            journal!.begin({ turn: 5, turnId: 't5' });
            journal!.append([{ message: { role: 'user', content: '起 lab' }, origin: 'public', turn: 5 }]);

            // 「重启」= 同一个库 / 数据根重新开一个 store
            const restarted = openTestStore(join(dir, 'diy.db'));
            const loaded = restarted.sessionJournal('bot:1').load();
            expect(loaded?.entries.map((entry) => entry.message.role)).toEqual(['user']);
            expect(loaded?.turn).toBe(0); // checkpoint 还没写过：turn 由下一次 commit 落
            store.db.close();
            restarted.db.close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('没有数据根（:memory:）⇒ 内存日志，语义与文件版一致', async () => {
        const store = openTestStore(':memory:');
        const journal = store.sessionJournal('bot:1');
        journal.begin({ turn: 1, turnId: 't1' });
        journal.append([{ message: { role: 'user', content: '内存' }, origin: 'public', turn: 1 }]);
        expect(journal.load()?.entries).toHaveLength(1);
        // 同一 (chat,bot) 取到同一个日志对象：序列化在它内部
        expect(store.sessionJournal('bot:1')).toBe(journal);
    });
});

describe('旧会话格式迁移（session_state / .json → .jsonl）', () => {
    it('表内联正文与 .json 都迁成 .jsonl，旧表与 .json 退役', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'diy-legacy-session-'));
        const file = join(dir, 'diy.db');
        try {
            mkdirSync(join(dir, 'sessions'), { recursive: true });
            const db = new DatabaseSync(file);
            db.exec(`
                CREATE TABLE session_state (
                    entity_id TEXT NOT NULL,
                    bot_profile_id TEXT NOT NULL,
                    turn INTEGER NOT NULL,
                    collapsed INTEGER NOT NULL,
                    entries TEXT NOT NULL,
                    usage TEXT,
                    log_seq INTEGER NOT NULL DEFAULT 0,
                    updated_at INTEGER NOT NULL,
                    PRIMARY KEY (entity_id, bot_profile_id)
                )
            `);
            const insert = db.prepare('INSERT INTO session_state VALUES (?,?,?,?,?,?,?,?)');
            insert.run(
                'chat:1',
                'bot:1',
                7,
                2,
                JSON.stringify([{ message: { role: 'user', content: '库里' }, origin: 'public' }]),
                null,
                11,
                Date.now(),
            );
            // 第二条：正文已搬到 .json（entries 为空串）
            insert.run('chat:2', 'bot:2', 4, 0, '', null, 5, Date.now());
            db.close();
            writeFileSync(
                join(dir, 'sessions', 'chat_2__bot_2.json'),
                JSON.stringify([{ message: { role: 'user', content: '文件里' }, origin: 'public' }]),
                'utf8',
            );

            const store = openTestStore(file);
            const first = store.sessionJournal('bot:1').load();
            expect(first?.turn).toBe(7);
            expect(first?.collapsed).toBe(2);
            // 旧表迁移：`log_seq` 本来就是「这个房间读到哪」→ 直接落成按房间的水位
            expect(first?.logSeqs['chat:1']).toBe(11);
            expect(first?.entries).toHaveLength(1);
            const second = store.sessionJournal('bot:2').load();
            expect(second?.entries[0]?.message.content).toBe('文件里');

            // 旧表 / 旧文件退役，新文件就位
            expect(
                store.db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE name='session_state'").get(),
            ).toBeUndefined();
            expect(existsSync(join(dir, 'sessions', 'bot_1.jsonl'))).toBe(true);
            expect(existsSync(join(dir, 'sessions', 'bot_2.jsonl'))).toBe(true);
            expect(existsSync(join(dir, 'sessions', 'chat_2__bot_2.json'))).toBe(false);
            store.db.close();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('侧栏的库侧聚合（2026-12-08 懒建之后，列表不能依赖 actor 存在）', () => {
    /*
     * 为什么这两条必须有：启动不再给每个房间预建 `BotRuntime`（那是启动慢的根因），
     * 于是「侧栏要显示的状态」不能再从 actor 内存里读 —— 没打开过的房间根本没有 actor。
     * 这两个查询就是那批状态的库侧真源。判据写在「有/没有」两种房间上，
     * 而不是钉具体实现，因为调用方的取舍（未激活时用哪个数）会变。
     */
    it('queuedByChat 只数还在排队的（pending），working / 已完结不算', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        store.saveChat({ id: 'task-quiet', type: 'task', data: { ...chat.data }, botId: '' });
        store.setDelivery({ chatId: chat.id, messageId: 'm-pending-1', botId: 'b1', state: 'pending' });
        store.setDelivery({ chatId: chat.id, messageId: 'm-pending-2', botId: 'b2', state: 'pending' });
        // working = 正在处理，不是「还在排队」
        store.setDelivery({ chatId: chat.id, messageId: 'm-working', botId: 'b1', state: 'working' });
        store.setDelivery({ chatId: chat.id, messageId: 'm-done', botId: 'b1', state: 'delivered' });

        const queued = store.queuedByChat();
        expect(queued[chat.id]).toBe(2);
        // 没有排队的房间不占键（调用方 `?? 0` 拿缺省）
        expect(queued['task-quiet']).toBeUndefined();
    });

    it('pendingAsksByChat 只收待答的，并带第一题题干', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        const request = {
            askId: 'ask-pending',
            questions: [{ id: 'q1', question: '发布到哪个环境？', kind: 'choice' as const }],
            at: 100,
        };
        store.putAsk({ askId: 'ask-pending', entityId: chat.id, at: 100, request, state: 'pending' });
        // 已收尾的不算「在等你回答」
        store.putAsk({
            askId: 'ask-answered',
            entityId: chat.id,
            at: 200,
            request: { ...request, askId: 'ask-answered' },
            state: 'answered',
            answer: { answers: [] },
            settledAt: 300,
        });

        expect(store.pendingAsksByChat()[chat.id]).toEqual(['发布到哪个环境？']);
    });
});

// ── 撞锁要等（2026-12-10 用户报 `database is locked`）─────────────────────────
//
// 判据：openStore 之后 `busy_timeout` 是 5000ms（缺省 0 = 另一个写者一提交就当场失败）。
describe('撞锁先等 5 秒，不是立刻报 database is locked', () => {
    it('busy_timeout = 5000', async () => {
        const store = openStore(':memory:');
        // 通过同一个连接问一次 PRAGMA（内存库同样支持）
        expect(store.db.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: 5000 });
        store.db.close();
    });
});
