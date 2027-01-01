// history.test.ts —— 历史检索与还原（RFC v2 / 批 8：u35–u37）。
//
// 钉住四件事（都是 bot 找历史时依赖的契约）：
//   ① Resource Ref 对 bot 不透明：buildRef 产出能 parseRef 原样解析回来，未知前缀要报错；
//   ② 全文只搜**抽取后的纯文本**：中文 2 字子串可搜（FTS trigram 不够 3 字走 LIKE），
//      JSON 字段名（`user` / `author`）不会误命中；分页游标稳定、换查询条件再传报 cursor-mismatch；
//   ③ get 按 ref 取原文，切片带 nextOffset 续读，拼起来逐字等于原文（截断不断链）；
//   ④ related 沿关系图/既有外键追关联（journal → workitem → batch / artifact），
//      coverage 如实报索引状态（无结果 ≠ 不存在）。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
    buildRef,
    describeRef,
    HISTORY_SOURCE_ADAPTERS,
    historyGet,
    historyMessages,
    historyOverview,
    historyRelated,
    historySearch,
    historySessionHistory,
    historyTimeline,
    historyTimelineConfigOf,
    parseRef,
} from '../src/history';
import { openTestStore, seedBot, TEST_PROJECT_ID } from './test-store';

type Store = ReturnType<typeof openTestStore>;

const chatItem = (id: string, at: number, text: string, opts: { role?: string; turn?: number } = {}) => ({
    id,
    seq: 0,
    at,
    order: 1,
    turn: opts.turn ?? 1,
    turnId: `turn-${String(opts.turn ?? 1)}`,
    type: 'chat' as const,
    status: 'done' as const,
    author: { id: 'human:ccc', role: opts.role ?? 'human' },
    data: { text },
});

const toolItem = (id: string, at: number, name: string, result: string, turn = 1) => ({
    id,
    seq: 0,
    at,
    order: 2,
    turn,
    turnId: `turn-${String(turn)}`,
    type: 'tool' as const,
    status: 'done' as const,
    data: { name, args: { path: '/tmp/x' }, result },
});

function addArtifact(
    store: Store,
    id: string,
    chatId: string,
    workItemId: string,
    opts: { url?: string; title?: string; createdAt?: number; sourceEntrySeq?: number } = {},
): void {
    store.db
        .prepare(
            'INSERT INTO work_artifacts (id, chat_id, workitem_id, kind, url, label, title, status, source_entry_seq, created_at) ' +
                'VALUES (?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
            id,
            chatId,
            workItemId,
            'doc',
            opts.url ?? `docs/plans/${id}.md`,
            id,
            opts.title ?? `产物 ${id}`,
            'live',
            opts.sourceEntrySeq ?? null,
            opts.createdAt ?? 5000,
        );
}

describe('Resource Ref（u35）', () => {
    it('buildRef / parseRef 往返，ref 原样保留 locator 各段', async () => {
        const ref = buildRef('conversation', 'chat', 'task-1', 'entry', 42);
        expect(ref).toBe('history://conversation/chat/task-1/entry/42');
        const parsed = parseRef(ref);
        expect(parsed).toMatchObject({ category: 'conversation', source: 'chat' });
        expect(parsed.segments.slice(2)).toEqual(['task-1', 'entry', '42']);
    });

    it('不是 history:// 的串报错（不静默解析成空 ref）', async () => {
        expect(() => parseRef('http://x/y')).toThrow(/ref/i);
    });
});

describe('history.search：纯文本检索 + 游标 + coverage（u35/u36）', () => {
    it('中文 2 字子串能搜到，JSON 字段名不会误命中，返回 snippet + ref + location', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-h1';
        store.appendItem(chatId, chatItem('u-1', 1000, '我们讨论一下压缩损耗问题', { turn: 1 }) as never);
        store.appendItem(chatId, chatItem('u-2', 2000, '同意，先改 history 层', { turn: 2 }) as never);
        store.appendItem(chatId, toolItem('tool-1', 3000, 'bash', 'grep 压缩 结果') as never);

        // 2 字中文（<3 字，FTS trigram 够不着 → 回退 LIKE on search_text）
        const twoChar = historySearch(store.db, { q: '压缩', filters: { chatId } });
        expect(twoChar.results.length).toBeGreaterThan(0);
        expect(twoChar.results.every((r) => r.snippet.includes('压缩'))).toBe(true);
        const hit = twoChar.results.find((r) => r.source === 'chat' && r.type === 'user_message');
        expect(hit).toBeDefined();
        expect(hit?.ref.startsWith('history://conversation/chat/')).toBe(true);
        expect(parseRef(hit!.ref).segments[2]).toBe(chatId);
        expect(hit?.location.chatId).toBe(chatId);

        // JSON 字段名（`author` / `role` 只在 item JSON 里）不命中
        const byJsonKey = historySearch(store.db, { q: 'author_role', filters: { chatId } });
        expect(byJsonKey.results).toEqual([]);

        // 工具条目走 execution 类
        const tool = historySearch(store.db, { q: 'grep', scope: ['execution'], filters: { chatId } });
        expect(tool.results.some((r) => r.type === 'tool_call' && r.evidenceLevel === 'E0')).toBe(true);
        store.db.close();
    });

    it('分页游标稳定（翻页不重不漏）；换查询再传旧 cursor 报 cursor-mismatch', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-h2';
        for (let i = 1; i <= 5; i += 1) {
            store.appendItem(chatId, chatItem(`u-${String(i)}`, 1000 + i * 100, `第${String(i)}条 关键词在` + String(i)) as never);
        }
        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        for (;;) {
            const page = historySearch(store.db, {
                q: '关键词',
                scope: ['conversation'],
                filters: { chatId },
                limit: 2,
                ...(cursor === undefined ? {} : { cursor }),
            });
            seen.push(...page.results.map((r) => r.ref));
            pages += 1;
            if (!page.hasMore) {
                expect(page.nextCursor).toBeNull();
                break;
            }
            expect(page.nextCursor).not.toBeNull();
            cursor = page.nextCursor ?? undefined;
            if (pages > 5) throw new Error('分页没在 5 页内结束');
        }
        expect(seen).toHaveLength(5);
        expect(new Set(seen).size).toBe(5);
        expect(pages).toBe(3);

        const first = historySearch(store.db, { q: '关键词', filters: { chatId }, limit: 2 });
        expect(first.nextCursor).not.toBeNull();
        expect(() =>
            historySearch(store.db, { q: '关键词改', filters: { chatId }, limit: 2, cursor: first.nextCursor ?? '' }),
        ).toThrow(/cursor-mismatch/);
        store.db.close();
    });
});

describe('历史索引回填清理（批 21 u36 / 迁移 130）', () => {
    it('agent_history_index_state 全归 indexed（新库不再有待回填状态）；129 的 NULL 部分索引保留给自检用', async () => {
        const store = openTestStore(':memory:');
        const states = store.db.prepare('SELECT source, state, note FROM agent_history_index_state').all() as Array<{
            source: string;
            state: string;
            note: string | null;
        }>;
        expect(states.length).toBeGreaterThan(0);
        expect(states.every((row) => row.state === 'indexed' && row.note === null)).toBe(true);
        const names = (store.db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE '%_search_null'")
            .all() as Array<{ name: string }>).map((r) => r.name);
        expect(names.sort()).toEqual([
            'agent_session_messages_search_null',
            'chat_entries_search_null',
            'work_journal_search_null',
        ]);
        store.db.close();
    });
});

describe('history.get：按 ref 取原文，切片续读不断链（u35）', () => {
    it('整段取回 = 原文；按 maxChars 切片用 nextOffset 拼回同一段，不丢字', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-g1';
        const text = '开头·' + '甲'.repeat(40) + '·结尾标记·结束';
        store.appendItem(chatId, chatItem('u-1', 1000, text) as never);
        const hit = historySearch(store.db, { q: '开头', filters: { chatId } }).results[0]!;

        const whole = historyGet(store.db, { ref: hit.ref });
        expect(whole.content).toBe(text);
        expect(whole.totalChars).toBe(text.length);
        expect(whole.hasMore).toBe(false);
        expect(whole.nextOffset).toBeNull();

        let offset: number | null = 0;
        let assembled = '';
        let calls = 0;
        while (offset !== null) {
            const slice = historyGet(store.db, { ref: hit.ref, range: { offset, maxChars: 17 } });
            assembled += slice.content;
            offset = slice.nextOffset;
            calls += 1;
            if (calls > 20) throw new Error('切片没在 20 次内结束');
        }
        expect(assembled).toBe(text);
        expect(calls).toBeGreaterThan(1);
        store.db.close();
    });

    it('找不到的 ref 报 ref-not-found', async () => {
        const store = openTestStore(':memory:');
        expect(() => historyGet(store.db, { ref: buildRef('conversation', 'chat', 'nope', 'entry', 999) })).toThrow(
            /ref-not-found/,
        );
        store.db.close();
    });
});

describe('history.related / overview：关联图与目录（u37）', () => {
    it('journal → WorkItem belongs_to；WorkItem → 产物 produced', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-r1';
        const req = store.saveWorkItem({ workId: chatId, workitem: '优化历史查找功能', status: 'open' });
        const journal = store.appendJournal(chatId, { kind: 'decision', text: '定了：先做统一入口', workitemId: req.id });
        addArtifact(store, 'art-1', chatId, req.id, { title: '历史查找 RFC' });

        const jRef = buildRef('decision', 'journal', chatId, journal.seq);
        const fromJournal = historyRelated(store.db, { ref: jRef });
        const refs = fromJournal.items.map((i) => `${i.relation}→${i.ref}`);
        expect(refs).toContain(`belongs_to→${buildRef('work', 'workitem', chatId, req.id)}`);

        const reqRef = buildRef('work', 'workitem', chatId, req.id);
        const fromReq = historyRelated(store.db, { ref: reqRef });
        expect(fromReq.items.some((i) => i.relation === 'produced' && i.ref === 'history://artifact/artifact/art-1')).toBe(true);
        expect(fromReq.items.some((i) => i.relation === 'discussed_in' && i.ref === jRef)).toBe(true);

        // relations 过滤只回要的那类（未知名字不炸，只是不命中）
        const onlyProduced = historyRelated(store.db, { ref: reqRef, relations: ['produced'] });
        expect(onlyProduced.items.every((i) => i.relation === 'produced')).toBe(true);
        expect(onlyProduced.items.length).toBeGreaterThan(0);
        const unknown = historyRelated(store.db, { ref: reqRef, relations: ['no_such_relation'] });
        expect(unknown.items).toEqual([]);
        store.db.close();
    });

    it('overview：带 id 给该房间的轮目录（一轮一行）；不带 id 给任务目录', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-o1';
        store.appendItem(chatId, chatItem('u-1', 1000, '第一轮的人话', { turn: 1 }) as never);
        store.appendItem(chatId, chatItem('b-1', 1100, '第一轮的回复', { role: 'agent', turn: 1 }) as never);
        store.appendItem(chatId, chatItem('u-2', 2000, '第二轮的人话', { turn: 2 }) as never);

        const turns = historyOverview(store.db, { id: chatId, scope: 'turn' });
        expect(turns.items.length).toBe(2);
        expect(turns.items.every((i) => i.kind === 'turn' && i.chatId === chatId)).toBe(true);
        expect(turns.items.some((i) => i.turn === 1 && (i.userIntent ?? '').includes('第一轮的人话'))).toBe(true);
        expect(turns.coverage.sourcesQueried.length).toBeGreaterThan(0);

        const work = historyOverview(store.db, { scope: 'work' });
        expect(work.items.every((i) => i.kind === 'task')).toBe(true);
        expect(work.budget.maxResults).toBeGreaterThan(0);
        store.db.close();
    });

    it('overview(scope=work, id=…) 把 WorkItem 排成工作单元目录，并带 budget', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-o2';
        store.saveWorkItem({ workId: chatId, workitem: '统一历史入口', status: 'open' });

        const res = historyOverview(store.db, { id: chatId, scope: 'work' });
        expect(res.items.some((i) => i.kind === 'workitem')).toBe(true);
        expect(res.budget.maxResults).toBeGreaterThan(0);
        expect(res.budget.maxOutputChars).toBeGreaterThan(0);
        expect(res.budget.usedChars).toBeGreaterThan(0);

        const filtered = historyOverview(store.db, { id: chatId, scope: 'work', topic: '统一历史入口' });
        expect(filtered.items.some((i) => i.kind === 'workitem')).toBe(true);
        store.db.close();
    });
});

describe('chat.sessionHistory 兼容薄壳（u35）', () => {
    it('仍用旧入参/旧返回形状，但走新检索（search_text），带 nextCursor / hasMore / coverage', async () => {
        const store = openTestStore(':memory:');
        const botId = 'task-s1';
        store.appendBotMessages(botId, 'out', [
            {
                message: { role: 'assistant', content: [{ type: 'text', text: '会话里的独特词：压缩损耗' }] },
                turn: 1,
            },
            {
                message: { role: 'assistant', content: [{ type: 'text', text: '第二轮无关内容' }] },
                turn: 2,
            },
        ]);

        const res = historySessionHistory(store.db, { botId, q: '压缩损耗' });
        expect(res.items.length).toBe(1);
        expect(res.items[0]?.snippet).toContain('压缩损耗');
        expect(res.items[0]?.role).toBe('assistant');
        expect(res.items[0]?.turn).toBe(1);
        expect(res).toHaveProperty('nextCursor');
        expect(res).toHaveProperty('hasMore');
        expect(res.coverage).toBeDefined();

        // 搜 JSON 字段名不命中（旧实现 LIKE 原始 JSON 会中）
        expect(historySessionHistory(store.db, { botId, q: 'assistant' }).items).toEqual([]);
        store.db.close();
    });

    it('limit 仍能到旧上限 100（不静默截到 50）', async () => {
        const store = openTestStore(':memory:');
        const botId = 'task-s2';
        store.appendBotMessages(
            botId,
            'out',
            Array.from({ length: 60 }, (_, i) => ({
                message: { role: 'assistant', content: [{ type: 'text', text: `第 ${String(i)} 条 关键词` }] },
                turn: 1,
            })),
        );
        const res = historySessionHistory(store.db, { botId, q: '关键词', limit: 100 });
        expect(res.items.length).toBe(60);
        expect(res.hasMore).toBe(false);
        store.db.close();
    });
});

describe('复审修项：describeRef / 外置工具输出 / supersededBy / adapter 契约', () => {
    it('describeRef 能取到 chat 条目的标题（segments 下标正确，不退化成 ref 原文）', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-dr';
        store.appendItem(chatId, chatItem('u-1', 1000, '一段话用来测 describeRef 标题') as never);
        const hit = historySearch(store.db, { q: 'describeRef', filters: { chatId } }).results[0]!;
        const desc = describeRef(store.db, hit.ref);
        expect(desc.title).toContain('describeRef');
        expect(desc.title).not.toBe(hit.ref);
        expect(desc.at).toBe(1000);
        store.db.close();
    });

    it('外置工具输出可续读：entry ref 的 get 读文件全文，outputRef 是 history ref，按它切片拼回全文', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hist-tool-'));
        const rel = 'runs/tool/2026-12-19/task-t1/c1.txt';
        mkdirSync(join(dir, 'runs/tool/2026-12-19/task-t1'), { recursive: true });
        const full = '输出行甲 '.repeat(40) + '结束标记';
        writeFileSync(join(dir, rel), full);
        const store = openTestStore(':memory:');
        const chatId = 'task-t1';
        store.appendItem(chatId, {
            id: 'tool-1',
            seq: 0,
            at: 1000,
            order: 1,
            turn: 1,
            turnId: 'turn-1',
            type: 'tool',
            status: 'done',
            data: { name: 'bash', args: { cmd: 'ls' }, output: { ref: rel, preview: { head: '首片' } } },
        } as never);

        const hit = historySearch(store.db, { q: 'bash', filters: { chatId } }).results.find((r) => r.type === 'tool_call')!;
        const entry = historyGet(store.db, { ref: hit.ref }, { home: dir });
        // 不再只拿到 preview 首片：直接读 runs/tool 文件全文
        expect(entry.content).toBe(full);
        expect(entry.outputRef?.ref).toMatch(/^history:\/\/execution\/tool-output\//);

        let offset = 0;
        let assembled = '';
        let calls = 0;
        for (;;) {
            const slice = historyGet(store.db, { ref: entry.outputRef!.ref, range: { offset, maxChars: 100 } }, { home: dir });
            assembled += slice.content;
            calls += 1;
            if (slice.nextOffset === null) break;
            offset = slice.nextOffset;
            if (calls > 50) throw new Error('切片没在 50 次内结束');
        }
        expect(assembled).toBe(full);
        expect(calls).toBeGreaterThan(1);
        store.db.close();
    });

    it('旧决策标 superseded + supersededBy 指向取代它的那条；新决策不标', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-sup';
        const req = store.saveWorkItem({ workId: chatId, workitem: '规则', status: 'open' });
        const j1 = store.appendJournal(chatId, { kind: 'decision', text: '先按甲方案', workitemId: req.id });
        const j2 = store.appendJournal(chatId, { kind: 'decision', text: '改成乙方案', workitemId: req.id });

        const rows = historySearch(store.db, { scope: ['decision'], filters: { chatId, workItemId: req.id } }).results;
        const r1 = rows.find((r) => r.location.seq === j1.seq)!;
        const r2 = rows.find((r) => r.location.seq === j2.seq)!;
        expect(r1.status).toBe('superseded');
        expect(r1.supersededBy).toBe(buildRef('decision', 'journal', chatId, j2.seq));
        expect(r2.supersededBy).toBeUndefined();
        store.db.close();
    });

    it('Source Adapter 契约：注册表五源都在，每个源自报 available / status / search', async () => {
        const store = openTestStore(':memory:');
        expect(HISTORY_SOURCE_ADAPTERS.map((a) => a.source)).toEqual(['chat', 'session', 'journal', 'work', 'artifact']);
        for (const adapter of HISTORY_SOURCE_ADAPTERS) {
            expect(adapter.available(store.db)).toBe(true);
            expect(typeof adapter.status(store.db).state).toBe('string');
            const draft = adapter.search(store.db, {
                input: {},
                terms: ['不存在的词'],
                cursor: undefined,
                limit: 5,
                scopes: new Set(['conversation', 'decision', 'execution', 'work', 'artifact', 'memory'] as const),
            });
            expect(Array.isArray(draft.rows)).toBe(true);
        }
        store.db.close();
    });
});

describe('history.messages：把发给 LLM 的消息历史按可读文本拉回来（u45）', () => {
    /** 造一个 rooms 有 bot 的库（agent_bots.domain_id = chatId）+ 两轮消息 */
    function seedMessages(): { store: Store; chatId: string; botId: string } {
        const store = openTestStore(':memory:');
        const chatId = 'task-m1';
        const botId = 'bot-m1';
        seedBot(store, { id: botId, type: 'project', domainId: chatId });
        const insert = store.db.prepare(
            'INSERT INTO agent_session_messages (bot_id, at, turn, kind, message, meta) VALUES (?,?,?,?,?,?)',
        );
        const add = (at: number, turn: number, message: unknown, meta: unknown): void => {
            insert.run(botId, at, turn, 'out', JSON.stringify(message), JSON.stringify(meta));
        };
        // 第 1 轮：用户（chat envelope）→ assistant（思考 + tool-call + 正文）→ tool → vars 增量 → 正文
        add(1000, 1, { role: 'user', content: 'chat:\n  - from: "human:我"\n    text: "旧问题"' }, {
            origin: 'public',
            envelope: { chat: [{ from: 'human:我', text: '旧问题' }] },
        });
        add(1001, 1, {
            role: 'assistant',
            content: [
                { type: 'reasoning', text: '想一下' },
                { type: 'tool-call', toolName: 'bash', input: { command: 'ls' } },
            ],
        }, { origin: 'self' });
        add(1002, 1, {
            role: 'tool',
            content: [{ type: 'tool-result', toolName: 'bash', output: { type: 'text', value: 'file.txt' } }],
        }, { origin: 'self' });
        add(1003, 1, { role: 'user', content: 'vars:\n  self: {}' }, { origin: 'self' });
        add(1004, 1, { role: 'assistant', content: [{ type: 'text', text: '旧结论' }] }, { origin: 'self' });
        // 第 2 轮：人话 + 结论
        add(2000, 2, { role: 'user', content: 'chat:\n  - from: "human:我"\n    text: "新问题"' }, {
            origin: 'public',
            envelope: { chat: [{ from: 'human:我', text: '新问题' }] },
        });
        add(2001, 2, { role: 'assistant', content: [{ type: 'text', text: '新结论' }] }, { origin: 'self' });
        return { store, chatId, botId };
    }

    it('缺省只回对话正文（chat envelope 取原文；跳过 vars 增量 / 思考 / 工具），不是元数据 JSON', async () => {
        const { store, chatId, botId } = seedMessages();
        const res = historyMessages(store.db, { id: chatId });
        expect(res.botId).toBe(botId);
        expect(res.turns).toEqual([2]);
        expect(res.items.map((i) => `${i.role}:${i.text}`)).toEqual(['user:human:我: 新问题', 'assistant:新结论']);

        const two = historyMessages(store.db, { id: chatId, turns: 2 });
        expect(two.turns).toEqual([1, 2]);
        expect(two.items.map((i) => i.text)).toEqual(['human:我: 旧问题', '旧结论', 'human:我: 新问题', '新结论']);
        expect(two.items.every((i) => i.kind === 'message')).toBe(true);
        store.db.close();
    });

    it('include 加 reasoning / tools / deltas：工具条带 tool 名，工具结果回正文', async () => {
        const { store, chatId } = seedMessages();
        const res = historyMessages(store.db, { id: chatId, turns: 2, include: ['reasoning', 'tools', 'deltas'] });
        const kinds = res.items.map((i) => i.kind);
        expect(kinds).toContain('reasoning');
        expect(kinds).toContain('tool-call');
        expect(kinds).toContain('tool-result');
        expect(kinds).toContain('delta');
        const toolResult = res.items.find((i) => i.kind === 'tool-result')!;
        expect(toolResult.tool).toBe('bash');
        expect(toolResult.text).toContain('file.txt');
        const toolCall = res.items.find((i) => i.kind === 'tool-call')!;
        expect(toolCall.tool).toBe('bash');
        expect(toolCall.text).toContain('ls');
        store.db.close();
    });

    it('预算：单条超 maxChars 截断并标 truncated；超 maxTotalChars 丢最早的并报 omittedBefore', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-m2';
        const botId = 'bot-m2';
        seedBot(store, { id: botId, type: 'project', domainId: chatId });
        const insert = store.db.prepare(
            'INSERT INTO agent_session_messages (bot_id, at, turn, kind, message, meta) VALUES (?,?,?,?,?,?)',
        );
        insert.run(botId, 1000, 1, 'out', JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'A'.repeat(50) }] }), null);
        insert.run(botId, 1001, 1, 'out', JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: 'B'.repeat(20) }] }), null);

        const cut = historyMessages(store.db, { id: chatId, maxChars: 10 });
        expect(cut.items[0]!.truncated).toBe(true);
        expect(cut.items[0]!.chars).toBe(50);
        expect(cut.items[0]!.text).toContain('+40 字');
        expect(cut.truncated).toBe(true);

        const budget = historyMessages(store.db, { id: chatId, maxTotalChars: 25 });
        expect(budget.items.map((i) => i.text)).toEqual(['B'.repeat(20)]);
        expect(budget.omittedBefore).toBe(1);
        expect(budget.totalChars).toBe(20);
        expect(budget.truncated).toBe(true);
        store.db.close();
    });

    it('find 不到 bot（房间没对应 bot）⇒ 空结果，不抛', async () => {
        const store = openTestStore(':memory:');
        const res = historyMessages(store.db, { id: 'no-such-chat' });
        expect(res.items).toEqual([]);
        expect(res.turns).toEqual([]);
        store.db.close();
    });
});

describe('history.messages 的 toolView：folded 复用轮内折叠 / full 全结果（#334 u4）', () => {
    /** 一条 bash 工具结果：YAML 头 + 5000 字正文 */
    const BODY = 'b'.repeat(5_000);
    const BASH = `---\nok: true\nexit_code: 0\nduration_ms: 123\ntruncated: false\n---\n${BODY}`;

    function seedBigTool(): { store: Store; chatId: string } {
        const store = openTestStore(':memory:');
        const chatId = 'task-v1';
        const botId = 'bot-v1';
        seedBot(store, { id: botId, type: 'project', domainId: chatId });
        const insert = store.db.prepare(
            'INSERT INTO agent_session_messages (bot_id, at, turn, kind, message, meta) VALUES (?,?,?,?,?,?)',
        );
        insert.run(
            botId,
            1000,
            1,
            'out',
            JSON.stringify({
                role: 'tool',
                content: [
                    { type: 'tool-result', toolCallId: 't1', toolName: 'bash', output: { type: 'text', value: BASH } },
                ],
            }),
            JSON.stringify({ origin: 'self' }),
        );
        return { store, chatId };
    }

    it("缺省 / toolView='full'：工具结果原样全结果（行为不变）", () => {
        const { store, chatId } = seedBigTool();
        const def = historyMessages(store.db, { id: chatId, include: ['tools'], maxChars: 8000 });
        const item = def.items.find((i) => i.kind === 'tool-result')!;
        expect(item.text).toBe(BASH);
        expect(item.folded).toBeUndefined();
        const full = historyMessages(store.db, { id: chatId, include: ['tools'], toolView: 'full', maxChars: 8000 });
        expect(full.items.find((i) => i.kind === 'tool-result')!.text).toBe(BASH);
        store.db.close();
    });

    it("toolView='folded'：与轮内折叠同款（头保留 + 正文留 200/200 + truncated:{offset,size}），folded:true", () => {
        const { store, chatId } = seedBigTool();
        const res = historyMessages(store.db, { id: chatId, include: ['tools'], toolView: 'folded' });
        const item = res.items.find((i) => i.kind === 'tool-result')!;
        expect(item.folded).toBe(true);
        expect(item.text).toContain('ok: true');
        expect(item.text).toContain('exit_code: 0');
        expect(item.text).toContain('duration_ms: 123');
        expect(item.text).toContain('truncated:\n  offset: 200\n  size: 4600');
        expect(item.text).toContain('已省略 4600 字符（offset 200）');
        expect(item.text).not.toContain('b'.repeat(300)); // 中段不在（原正文 5000）
        store.db.close();
    });

    it("toolView='folded'：折不动的小结果原样（folded 不置位）；非 tool 项不变", () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-v2';
        const botId = 'bot-v2';
        seedBot(store, { id: botId, type: 'project', domainId: chatId });
        const insert = store.db.prepare(
            'INSERT INTO agent_session_messages (bot_id, at, turn, kind, message, meta) VALUES (?,?,?,?,?,?)',
        );
        insert.run(
            botId,
            1000,
            1,
            'out',
            JSON.stringify({ role: 'assistant', content: [{ type: 'text', text: '普通回答' }] }),
            null,
        );
        insert.run(
            botId,
            1001,
            1,
            'out',
            JSON.stringify({
                role: 'tool',
                content: [{ type: 'tool-result', toolName: 'bash', output: { type: 'text', value: 'short output' } }],
            }),
            null,
        );
        const res = historyMessages(store.db, { id: chatId, include: ['tools'], toolView: 'folded' });
        expect(res.items.find((i) => i.kind === 'message')!.text).toBe('普通回答');
        const tool = res.items.find((i) => i.kind === 'tool-result')!;
        expect(tool.text).toBe('short output');
        expect(tool.folded).toBeUndefined();
        store.db.close();
    });
});

describe('codex review 4 项修复（2026-12-19，PR #1135）', () => {
    it('kinds 全是 journal-only（decision）时 timeline 不能退回「不过滤」', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-k1';
        store.appendItem(chatId, chatItem('u-1', 1000, '普通对话 关键词甲乙', { turn: 1 }) as never);
        store.appendJournal(chatId, { kind: 'decision', text: '决定：统一走新入口' });

        // 2026-12-31 Work #304 u4：无 chatId 要显式 scope
        const res = historySearch(store.db, { scope: ['decision'], filters: { kinds: ['decision'] } });
        expect(res.results.length).toBeGreaterThan(0);
        expect(res.results.every((r) => r.source === 'journal')).toBe(true);
        store.db.close();
    });

    it('session 源：assistant 里的 tool-call 计入 execution（scope 与 kinds 都找得到 invocation）', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-s1';
        const botId = 'bot-s1';
        seedBot(store, { id: botId, type: 'project', domainId: chatId });
        const insert = store.db.prepare(
            'INSERT INTO agent_session_messages (bot_id, at, turn, kind, message, meta, search_text) VALUES (?,?,?,?,?,?,?)',
        );
        const tcMsg = {
            role: 'assistant',
            content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'bash', input: { command: 'ls' } }],
        };
        insert.run(botId, 1000, 1, 'out', JSON.stringify(tcMsg), null, 'bash ls');
        const resultMsg = {
            role: 'tool',
            content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'bash', output: { type: 'text', value: 'a.txt' } }],
        };
        insert.run(botId, 1001, 1, 'out', JSON.stringify(resultMsg), null, '[bash] a.txt');

        const exec = historySearch(store.db, { scope: ['execution'], filters: { chatId } });
        expect(exec.results.some((r) => r.type === 'tool_call' && r.location.role === 'assistant')).toBe(true);

        const byKind = historySearch(store.db, { filters: { chatId, kinds: ['tool_call'] } });
        expect(byKind.results.some((r) => r.location.role === 'assistant')).toBe(true);

        // 只查 conversation：assistant 带 tool-call 的消息还能命中（不丢对话）
        const conv = historySearch(store.db, { scope: ['conversation'], filters: { chatId } });
        expect(conv.results.some((r) => r.location.role === 'assistant')).toBe(true);
        store.db.close();
    });

    it('overview 无 id（任务目录）真的套用 topic / from / to 过滤', async () => {
        const store = openTestStore(':memory:');
        const input = (id: string, extra: Record<string, unknown> = {}) => ({
            id,
            title: id,
            projectId: TEST_PROJECT_ID,
            dir: null,
            status: 'open',
            closedAt: null,
            modelKey: 'm',
            ...extra,
        });
        store.saveWork(input('t-a', { title: '甲 找接口', createdAt: 1000 }) as never);
        store.saveWork(input('t-b', { title: '乙 找接口', createdAt: 2000 }) as never);
        // saveWork 会把 updated_at 写成现在 —— 直接钉成想测的时间
        store.db.prepare('UPDATE work_works SET updated_at = ? WHERE id = ?').run(1000, 't-a');
        store.db.prepare('UPDATE work_works SET updated_at = ? WHERE id = ?').run(2000, 't-b');

        const all = historyOverview(store.db, {});
        expect(all.items.length).toBe(2);
        const byTopic = historyOverview(store.db, { topic: '找接口' });
        expect(byTopic.items.length).toBe(2);
        const byTopicMiss = historyOverview(store.db, { topic: '不存在的词' });
        expect(byTopicMiss.items).toEqual([]);
        const byTime = historyOverview(store.db, { from: 1500 });
        expect(byTime.items.map((i) => i.chatId)).toEqual(['t-b']);
        store.db.close();
    });

    it('related(turn ref) 认 relations 过滤：只要 produced 时不返回 discussed_in', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-r1';
        const botId = 'bot-r1';
        seedBot(store, { id: botId, type: 'project', domainId: chatId });
        store.db
            .prepare(
                'INSERT INTO agent_session_messages (bot_id, at, turn, kind, message, meta) VALUES (?,?,?,?,?,?)',
            )
            .run(botId, 1000, 1, 'out', JSON.stringify({ role: 'user', content: 'hi' }), null);
        const ref = buildRef('work', 'turn', chatId, 1);

        const onlyProduced = historyRelated(store.db, { ref, relations: ['produced'] });
        expect(onlyProduced.items.some((i) => i.relation === 'discussed_in')).toBe(false);
        const all = historyRelated(store.db, { ref });
        expect(all.items.some((i) => i.relation === 'discussed_in')).toBe(true);
        store.db.close();
    });
});

describe('history.timeline：两档预算历史找回（u13）', () => {
    const noticeItem = (id: string, at: number, text: string, turn = 1) => ({
        id,
        seq: 0,
        at,
        order: 1,
        turn,
        turnId: `turn-${String(turn)}`,
        type: 'notice' as const,
        status: 'done' as const,
        data: { kind: 'compact-result', text },
    });
    const reasoningItem = (id: string, at: number, turn = 1) => ({
        id,
        seq: 0,
        at,
        order: 1,
        turn,
        turnId: `turn-${String(turn)}`,
        type: 'reasoning' as const,
        status: 'done' as const,
        data: { text: '想了想' },
    });

    function seedTimeline(): { store: Store; chatId: string } {
        const store = openTestStore(':memory:');
        const chatId = 'task-tl1';
        store.appendItem(chatId, chatItem('u-1', 1000, '第一轮的人话', { turn: 1 }) as never);
        store.appendItem(chatId, reasoningItem('r-1', 1010, 1) as never);
        store.appendItem(chatId, toolItem('t-1', 1020, 'bash', 'grep 结果', 1) as never);
        store.appendItem(chatId, toolItem('t-2', 1030, 'read', 'file 内容', 1) as never);
        store.appendItem(chatId, chatItem('b-1', 1040, '第一轮的结论', { role: 'agent', turn: 1 }) as never);
        store.appendItem(chatId, noticeItem('n-1', 1050, '压缩完成', 1) as never);
        store.appendItem(chatId, chatItem('u-2', 2000, '第二轮的人话', { turn: 2 }) as never);
        store.appendItem(chatId, chatItem('b-2', 2100, '第二轮的结论', { role: 'agent', turn: 2 }) as never);
        return { store, chatId };
    }

    it('tier1：user/agent/notice 逐条，连续 tool/reasoning 折成一行 steps-index（带 ref 可 get）', async () => {
        const { store, chatId } = seedTimeline();
        const res = historyTimeline(store.db, { id: chatId });
        expect(res.tier1.budgetTokens).toBe(30000);
        expect(res.tier2.budgetTokens).toBe(10000);
        expect(res.tier1.items.map((i) => i.kind)).toEqual(['user', 'steps', 'agent', 'notice', 'user', 'agent']);
        const steps = res.tier1.items[1]!;
        expect(steps.toolCount).toBe(2);
        expect(steps.reasoningCount).toBe(1);
        expect(steps.tools).toEqual(['bash', 'read']);
        expect(steps.seqTo ?? 0).toBeGreaterThan(steps.seq);
        expect(steps.text).toContain('[steps]');
        expect(steps.text).toContain('turnFrom: 1');
        expect(steps.ref).toBeDefined();
        // ref 指向段首条目，可直接 history.get（段内其余条目用 seqFrom..seqTo 再查）
        const got = historyGet(store.db, { ref: steps.ref! });
        expect(got.seq).toBe(steps.seq);
        expect(got.content.length).toBeGreaterThan(0);
        // 时间正序，且 token 估算有值
        const seqs = res.tier1.items.map((i) => i.seq);
        expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);
        expect(res.tier1.items.every((i) => i.tokens > 0)).toBe(true);
        expect(res.tier1.omittedBefore).toBe(0);
        expect(res.tier1.truncated).toBe(false);
        expect(res.older.hint).toBe('');
        store.db.close();
    });

    it('预算看完：tier1 只保最近的（omittedBefore / older 提示），tier2 向前接更早的 user 发言', async () => {
        const { store, chatId } = seedTimeline();
        const tiny = historyTimeline(store.db, { id: chatId, timelineTokens: 10, olderUserTokens: 10000 });
        expect(tiny.tier1.items).toHaveLength(1);
        expect(tiny.tier1.items[0]!.kind).toBe('agent');
        expect(tiny.tier1.items[0]!.text).toBe('第二轮的结论');
        expect(tiny.tier1.truncated).toBe(true);
        expect(tiny.tier1.omittedBefore).toBeGreaterThan(0);
        // tier2 接 tier1 之前更早的 user 发言（两条：u-1 / u-2），全是 user 且按时间正序
        expect(tiny.tier2.items.every((i) => i.kind === 'user')).toBe(true);
        expect(tiny.tier2.items.map((i) => i.text)).toEqual(['第一轮的人话', '第二轮的人话']);
        expect(tiny.older.hint).toContain('api.history.search');
        expect(tiny.older.remainingEntries).toBeGreaterThan(0);
        expect(tiny.older.oldestSeq).toBe(tiny.tier2.items[0]!.seq);

        // tier2 也卡预算：olderUserTokens 只够一条 → 更早的那条进 omittedBefore + remainingUserMessages > 0
        const two = historyTimeline(store.db, { id: chatId, timelineTokens: 10, olderUserTokens: 8 });
        expect(two.tier2.items.map((i) => i.text)).toEqual(['第二轮的人话']);
        expect(two.tier2.truncated).toBe(true);
        expect(two.tier2.omittedBefore).toBe(1);
        expect(two.older.remainingUserMessages).toBeGreaterThan(0);
        store.db.close();
    });

    it('单条超长截断并标 truncated（全文用 ref 取）；<home>/history.json 可覆盖两档预算', async () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-tl2';
        store.appendItem(chatId, chatItem('u-1', 1000, 'A'.repeat(80), { turn: 1 }) as never);
        const cut = historyTimeline(store.db, { id: chatId, maxItemChars: 20 });
        expect(cut.tier1.items[0]!.truncated).toBe(true);
        expect(cut.tier1.items[0]!.chars).toBe(80);
        expect(cut.tier1.items[0]!.text).toContain('+60 字');
        const got = historyGet(store.db, { ref: cut.tier1.items[0]!.ref! });
        expect(got.content).toBe('A'.repeat(80));

        const home = mkdtempSync(join(tmpdir(), 'diy-history-cfg-'));
        writeFileSync(join(home, 'history.json'), JSON.stringify({ timelineTokens: 1234, olderUserTokens: 567 }));
        expect(historyTimelineConfigOf(home)).toEqual({ timelineTokens: 1234, olderUserTokens: 567 });
        const cfg = historyTimeline(store.db, { id: chatId }, { home });
        expect(cfg.tier1.budgetTokens).toBe(1234);
        expect(cfg.tier2.budgetTokens).toBe(567);
        // 没配 / 坏 JSON → 缺省
        expect(historyTimelineConfigOf(join(home, 'nope'))).toEqual({ timelineTokens: 30000, olderUserTokens: 10000 });
        store.db.close();
    });

    it('空房间不抛，两档空、older 无提示', async () => {
        const store = openTestStore(':memory:');
        const res = historyTimeline(store.db, { id: 'no-such-chat' });
        expect(res.tier1.items).toEqual([]);
        expect(res.tier2.items).toEqual([]);
        expect(res.older.hint).toBe('');
        expect(res.older.oldestSeq).toBeNull();
        store.db.close();
    });
});
