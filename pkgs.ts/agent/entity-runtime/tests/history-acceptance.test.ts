// history-acceptance.test.ts —— 历史检索验收测试集（RFC v2 §14 / 批 8 u38）。
//
// 不是接口单测，是**真实问题场景**（取自 2026-12-19 实测的 199 次找历史调用）：
// 每个场景计量「要调几次工具、首屏多大、截断有没有丢内容、无结果说不说得清」。
// 量化口径（RFC §14）：普通查询 ≤2 次工具调用、复杂还原 ≤5 次、首屏 ≤6 KB、分页/截断不丢内容。
import { describe, expect, it } from 'vitest';
import {
    backfillHistorySearch,
    buildRef,
    historyGet,
    historyOverview,
    historyRelated,
    historySearch,
} from '../src/history';
import { openTestStore } from './test-store';

const chatItem = (id: string, at: number, text: string, opts: { role?: string; turn?: number } = {}) => ({
    id,
    seq: 0,
    at,
    order: 1,
    turn: opts.turn ?? 1,
    turnId: `turn-${String(opts.turn ?? 1)}`,
    type: 'chat' as const,
    status: 'done' as const,
    author: { id: opts.role === 'bot' ? 'bot:1' : 'human:ccc', role: opts.role ?? 'human' },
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
    data: { name, args: { cmd: 'x' }, result },
});

/** 首屏体积：响应 JSON 字符数（RFC 指标 ≤ 6 KB） */
const pageBytes = (value: unknown): number => JSON.stringify(value).length;

describe('历史检索验收：12 个真实问题场景（RFC §14）', () => {
    it('① 某次决策 + 原始讨论：search 定位 → get 原文，2 次调用拿全', () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-a1';
        const req = store.saveRequirement({ taskId: chatId, requirement: '统一历史检索入口', status: 'open' });
        store.appendItem(chatId, chatItem('u-1', 1000, '我们讨论一下历史查找用什么接口', { turn: 1 }) as never);
        store.appendJournal(chatId, { kind: 'decision', text: '定了：用 history 域统一入口，先 search 再 get', requirement: req.id });
        backfillHistorySearch(store.db, { maxRows: 100 });

        let calls = 0;
        const found = historySearch(store.db, { q: 'history 域统一入口', filters: { chatId } });
        calls += 1;
        expect(found.results.length).toBeGreaterThan(0);
        expect(pageBytes(found)).toBeLessThanOrEqual(6000);
        const hit = found.results[0]!;
        const detail = historyGet(store.db, { ref: hit.ref });
        calls += 1;
        expect(detail.content).toContain('history 域统一入口');
        expect(calls).toBeLessThanOrEqual(2);
        store.db.close();
    });

    it('② 用户原话：按原话片段搜回（get 的全文 = 用户当时那句）', () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-a2';
        const original = '别把压缩摘要当证据，用户原话必须能找回来';
        store.appendItem(chatId, chatItem('u-1', 1000, original) as never);

        const res = historySearch(store.db, { q: '压缩摘要当证据', filters: { chatId } });
        expect(res.results.length).toBe(1);
        const detail = historyGet(store.db, { ref: res.results[0]!.ref });
        expect(detail.content).toBe(original);
        expect(res.results[0]!.evidenceLevel).toBe('E0');
        store.db.close();
    });

    it('③ 某次工具输出的完整读法：get 拿全文，按 nextOffset 续读不丢内容', () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-a3';
        const output = '日志行 '.repeat(300) + '最后一行 END';
        store.appendItem(chatId, toolItem('tool-1', 1000, 'bash', output) as never);

        const res = historySearch(store.db, { q: 'bash', scope: ['execution'], filters: { chatId } });
        const hit = res.results.find((r) => r.type === 'tool_call')!;
        let offset = 0;
        let text = '';
        for (let i = 0; i < 20; i += 1) {
            const slice = historyGet(store.db, { ref: hit.ref, range: { offset, maxChars: 700 } });
            text += slice.content;
            if (slice.nextOffset === null) break;
            offset = slice.nextOffset;
        }
        expect(text).toContain('最后一行 END');
        expect(text.length).toBeGreaterThanOrEqual(output.length);
        store.db.close();
    });

    it('④ 旧批次 + 产物：overview 目录看到批次，related 追到产物与需求', () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-a4';
        const req = store.saveRequirement({ taskId: chatId, requirement: '旧批次里的需求', status: 'done' });
        const batch = store.saveBatch({ taskId: chatId, title: '旧批次', requirements: [req.id], status: 'active' });
        store.db
            .prepare(
                'INSERT INTO work_artifacts (id, chat_id, requirement_id, kind, url, label, title, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            )
            .run('art-a4', chatId, req.id, 'doc', 'docs/plans/a4.md', 'a4', 'A4 设计稿', 'live', 2000);

        const overview = historyOverview(store.db, { id: chatId, scope: 'work' });
        expect(pageBytes(overview)).toBeLessThanOrEqual(6000);
        const batchItem = overview.items.find((i) => i.kind === 'batch')!;
        expect(batchItem).toBeDefined();
        expect(batchItem.ref).toBe(buildRef('work', 'batch', chatId, batch.id));

        const reqRef = buildRef('work', 'requirement', chatId, req.id);
        const rel = historyRelated(store.db, { ref: reqRef });
        expect(rel.items.some((i) => i.relation === 'produced' && i.ref === 'history://artifact/artifact/art-a4')).toBe(true);
        store.db.close();
    });

    it('⑤ 跨源命中：同一次 search 覆盖 chat / journal / artifact 多个源', () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-a5';
        const req = store.saveRequirement({ taskId: chatId, requirement: '历史检索索引重建', status: 'open' });
        store.appendItem(chatId, chatItem('u-1', 1000, '聊一下 历史检索索引 的事') as never);
        store.appendJournal(chatId, { kind: 'progress', text: '历史检索索引 已经回填完成', requirement: req.id });
        store.db
            .prepare(
                'INSERT INTO work_artifacts (id, chat_id, requirement_id, kind, url, label, title, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
            )
            .run('art-a5', chatId, req.id, 'doc', 'docs/plans/a5.md', 'a5', '历史检索索引 设计', 'live', 3000);

        const res = historySearch(store.db, { q: '历史检索索引', filters: { chatId } });
        const sources = new Set(res.results.map((r) => r.source));
        expect(sources.has('chat')).toBe(true);
        expect(sources.has('journal')).toBe(true);
        expect(sources.has('artifact')).toBe(true);
        expect(res.coverage.sourcesQueried.length).toBeGreaterThanOrEqual(3);
        store.db.close();
    });

    it('⑥ 中文 2 字短词有效（FTS trigram 不够 3 字时回退 LIKE）', () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-a6';
        store.appendItem(chatId, chatItem('u-1', 1000, '这次压缩把旧行折叠了') as never);
        const res = historySearch(store.db, { q: '压缩', filters: { chatId } });
        expect(res.results.length).toBe(1);
        expect(res.results[0]!.snippet).toContain('压缩');
        store.db.close();
    });

    it('⑦ 多结果稳定分页：limit=2 翻完 7 条不重不漏', () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-a7';
        for (let i = 1; i <= 7; i += 1) {
            store.appendItem(chatId, chatItem(`u-${String(i)}`, 1000 + i * 10, `第${String(i)}条 分页样本`) as never);
        }
        const seen: string[] = [];
        let cursor: string | undefined;
        for (let page = 0; page < 10; page += 1) {
            const res = historySearch(store.db, {
                q: '分页样本',
                filters: { chatId },
                limit: 2,
                ...(cursor === undefined ? {} : { cursor }),
            });
            seen.push(...res.results.map((r) => r.ref));
            if (!res.hasMore) break;
            cursor = res.nextCursor ?? undefined;
        }
        expect(seen).toHaveLength(7);
        expect(new Set(seen).size).toBe(7);
        store.db.close();
    });

    it('⑧ 索引未完成：无结果时 coverage 说清「没找着还是没覆盖」，不静默说没有', () => {
        const store = openTestStore(':memory:');
        store.db
            .prepare(
                'INSERT INTO chat_entries (chat_id, item_id, type, scope, status, turn, author_role, at, item) VALUES (?,?,?,?,?,?,?,?,?)',
            )
            .run(
                'task-a8',
                'old-1',
                'chat',
                'chat',
                'done',
                1,
                'human',
                1000,
                JSON.stringify(chatItem('old-1', 1000, '没回填的老行 关键词甲乙')),
            );
        const res = historySearch(store.db, { q: '关键词甲乙', filters: { chatId: 'task-a8' } });
        expect(res.results).toEqual([]);
        expect(res.coverage.complete).toBe(false);
        expect(res.coverage.indexStatus['chat']).not.toBe('indexed');

        backfillHistorySearch(store.db, { maxRows: 100 });
        const after = historySearch(store.db, { q: '关键词甲乙', filters: { chatId: 'task-a8' } });
        expect(after.results).toHaveLength(1);
        expect(after.coverage.complete).toBe(true);
        store.db.close();
    });

    it('⑨ 摘要 → 原文：从压缩 note 走 related(summarized_from) 找到被折叠的旧行', () => {
        const store = openTestStore(':memory:');
        const botId = 'task-a9';
        store.appendBotMessages(botId, 'out', [
            { message: { role: 'assistant', content: [{ type: 'text', text: '旧结论甲' }] }, turn: 1 },
            { message: { role: 'assistant', content: [{ type: 'text', text: '旧结论乙' }] }, turn: 2 },
        ]);
        store.appendBotMessages(botId, 'note', [
            { message: { role: 'user', content: '轮 1–2 已折叠的摘要' } },
        ]);
        store.db
            .prepare('UPDATE agent_session_messages SET retired_at = ? WHERE bot_id = ? AND turn <= 2')
            .run(5000, botId);
        backfillHistorySearch(store.db, { maxRows: 100 });

        const noteRows = historySearch(store.db, { scope: ['memory'], filters: { agentId: botId } }).results;
        const note = noteRows.find((r) => r.type === 'summary')!;
        expect(note).toBeDefined();
        expect(note.evidenceLevel).toBe('E3');

        const rel = historyRelated(store.db, { ref: note.ref });
        const from = rel.items.filter((i) => i.relation === 'summarized_from');
        expect(from.length).toBe(2);
        store.db.close();
    });

    it('⑩ 新旧决策 supersedes：旧决策带 supersededBy，指向取代它的新决策', () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-a10';
        const req = store.saveRequirement({ taskId: chatId, requirement: '路由口径', status: 'open' });
        store.appendJournal(chatId, { kind: 'decision', text: '旧口径：一律先查账本', requirement: req.id });
        store.appendJournal(chatId, { kind: 'decision', text: '新口径：按问题类型选域', requirement: req.id });
        backfillHistorySearch(store.db, { maxRows: 100 });

        const rows = historySearch(store.db, { scope: ['decision'], filters: { chatId, requirementId: req.id } }).results;
        const oldOne = rows.find((r) => r.snippet.includes('旧口径'))!;
        expect(oldOne.status).toBe('superseded');
        expect(oldOne.supersededBy).toMatch(/^history:\/\/decision\/journal\//);
        store.db.close();
    });

    it('⑪ 跨房间查询：不带 chatId 能搜到两个房间，带 chatId 只回一个', () => {
        const store = openTestStore(':memory:');
        store.appendItem('task-r1', chatItem('u-1', 1000, '跨房间样本 甲') as never);
        store.appendItem('task-r2', chatItem('u-2', 2000, '跨房间样本 乙') as never);

        const both = historySearch(store.db, { q: '跨房间样本' });
        expect(new Set(both.results.map((r) => r.location.chatId)).size).toBe(2);
        const one = historySearch(store.db, { q: '跨房间样本', filters: { chatId: 'task-r2' } });
        expect(one.results).toHaveLength(1);
        expect(one.results[0]!.location.chatId).toBe('task-r2');
        store.db.close();
    });

    it('⑫ 首屏 ≤ 6 KB：默认 search 响应（10 条左右）体积在预算内，且带 coverage/budget', () => {
        const store = openTestStore(':memory:');
        const chatId = 'task-a12';
        for (let i = 1; i <= 15; i += 1) {
            store.appendItem(chatId, chatItem(`u-${String(i)}`, 1000 + i * 10, `预算样本 ${String(i)}：` + '字'.repeat(300)) as never);
        }
        const res = historySearch(store.db, { q: '预算样本', filters: { chatId } });
        expect(pageBytes(res)).toBeLessThanOrEqual(6000);
        expect(res.results.length).toBeGreaterThan(0);
        expect(res.coverage).toBeDefined();
        expect(res.budget.maxOutputChars).toBeGreaterThan(0);
        store.db.close();
    });
});
