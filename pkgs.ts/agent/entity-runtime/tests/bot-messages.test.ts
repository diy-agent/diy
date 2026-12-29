// bot-messages.test.ts —— bot 上下文落表（2026-12-12，u256）。
//
// 这张表是 **TurnEngine 的真源**（将来 `load()` 只读它）：`in` 收到的 / `out` 产出的（含
// thinking、工具往返）/ `note` 压缩占位。所以这里钉三件事：
//   ① 三种 kind 都落得进去，`source` 幂等（崩溃重投不会多一行）；
//   ② 接线是对的 —— 走 `journal.append` / `recordIn` / `recordNote` 就会进表（不是只有 store 方法能用）；
//   ③ 删房间会连它一起清掉（一房一 bot 之后 bot id = 房间 id）。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openStore } from '../src/db';
import { openTestStore } from './test-store';
import type { TranscriptEntry } from '@diy-agent/agent';
import type { Chat } from '@diy-agent/agent';

const out = (text: string, turn = 1): TranscriptEntry => ({
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    origin: 'self',
    turn,
});
const inbound = (chat: string, seq: number, text: string): TranscriptEntry => ({
    message: { role: 'user', content: text },
    origin: 'public',
    chat,
    seq,
});
const note: TranscriptEntry = {
    message: { role: 'user', content: 'notify:\n  - kind: compact\n    summary: "更早的 3 条已折叠"' },
    origin: 'note',
};

const chat: Chat = {
    id: 'task-bm',
    type: 'task',
    data: { title: '上下文落表', status: 'open', projectId: 'proj:test' },
    botId: 'task-bm',
};

describe('bot_messages（u256）', () => {
    it('三种 kind 都落得进去，按 seq 顺序读回来', async () => {
        const store = openTestStore(':memory:');
        store.appendBotMessages('b1', 'in', [{ message: { role: 'user', content: '到了' }, chat: 'r', seq: 7 }]);
        store.appendBotMessages('b1', 'out', [{ message: { role: 'assistant', content: '收到' }, turn: 2 }]);
        store.appendBotMessages('b1', 'note', [{ message: { role: 'user', content: '折叠说明' } }]);

        const rows = store.botMessagesOf('b1', Number.MAX_SAFE_INTEGER);
        expect(rows.map((row) => row.kind)).toEqual(['note', 'out', 'in']); // 新→旧
        expect(rows.at(-1)?.source).toBe('r:7'); // `in` 的幂等键 = 上游 id
        expect(rows[1]?.turn).toBe(2);
        expect(rows[0]?.source).toBeNull(); // 只有 `in` 带 source
    });

    it('`in` 按 source 幂等：同一条重投两次只有一行', async () => {
        const store = openTestStore(':memory:');
        const entry = { message: { role: 'user', content: '一样的一句' }, chat: 'r', seq: 9 };
        store.appendBotMessages('b1', 'in', [entry]);
        store.appendBotMessages('b1', 'in', [entry]);
        // messageId 优先（有 item id 时用它，seq 只是兜底）
        store.appendBotMessages('b1', 'in', [{ ...entry, seq: 10, messageId: 'u-42' }]);
        store.appendBotMessages('b1', 'in', [{ ...entry, seq: 10, messageId: 'u-42' }]);

        const rows = store.botMessagesOf('b1', Number.MAX_SAFE_INTEGER);
        expect(rows).toHaveLength(2);
        expect(rows.map((row) => row.source).sort()).toEqual(['r:9', 'u-42']);
    });

    it('接线：journal.append / recordIn / recordNote 都落表（这是 session 真正走的路）', async () => {
        const store = openTestStore(':memory:');
        const journal = store.sessionJournal('bot-x');
        journal.append([out('我产出的')]);
        journal.recordIn?.([inbound('r1', 3, '我收到的')]);
        journal.recordNote?.(note);

        const rows = store.botMessagesOf('bot-x', Number.MAX_SAFE_INTEGER);
        expect(rows.map((row) => row.kind)).toEqual(['note', 'in', 'out']);
    });

    it('删房间连带清掉它的上下文（按 domain_id 找到这个房自己的 bot）', async () => {
        const store = openTestStore(':memory:');
        store.saveChat(chat);
        const botId = store.ensureBot('assistant', chat.id);
        store.appendBotMessages(botId, 'out', [{ message: { role: 'assistant', content: 'x' } }]);
        expect(store.botMessagesOf(botId, Number.MAX_SAFE_INTEGER)).toHaveLength(1);

        store.deleteChat(chat.id);
        expect(store.botMessagesOf(botId, Number.MAX_SAFE_INTEGER)).toEqual([]);
    });
});

describe('searchBotMessages：会话历史检索（含已折叠的退休行）', () => {
    it('能按关键词搜回已折叠的旧行，按轮号过滤，includeRetired=false 只看当前上下文', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'bm-search-'));
        const store = openStore(join(dir, 'diy.db'));
        try {
            const botId = 'bot-s';
            const journal = store.sessionJournal(botId);
            const old = out('旧结论：压缩损耗出在摘要输入', 1);
            const oldTool: TranscriptEntry = {
                message: {
                    role: 'tool',
                    content: [
                        {
                            type: 'tool-result',
                            toolCallId: 'c1',
                            toolName: 'read',
                            output: { type: 'text', value: '文件内容 compaction.ts' },
                        },
                    ],
                },
                origin: 'self',
                turn: 1,
            };
            const tail = out('最新结论', 2);
            journal.append([old, oldTool, tail]);
            // 压缩：旧行标 retired（不删），活行只剩 note + 尾巴
            journal.recordNote?.(note);
            journal.commit({ turn: 2, collapsed: 2, entries: [note, tail], logSeqs: {} });

            // 缺省包含退休行：旧行还在、带 retired 标记
            const hit = store.searchBotMessages(botId, { q: '压缩损耗' });
            expect(hit).toHaveLength(1);
            expect(hit[0]?.retired).toBe(true);
            expect(hit[0]?.turn).toBe(1);
            expect(hit[0]?.role).toBe('assistant');
            expect(hit[0]?.snippet).toContain('压缩损耗出在摘要输入');

            // 工具结果的正文也能搜到
            const toolHit = store.searchBotMessages(botId, { q: 'compaction.ts' });
            expect(toolHit[0]?.snippet).toContain('compaction.ts');
            expect(toolHit[0]?.role).toBe('tool');

            // 轮号过滤（退休行也算：上面那条 turn 2 的重写尾巴 + 旧尾巴）
            const byTurn = store.searchBotMessages(botId, { turnFrom: 2 });
            expect(byTurn.length).toBeGreaterThan(0);
            expect(byTurn.every((h) => h.turn === 2)).toBe(true);
            expect(store.searchBotMessages(botId, { turnFrom: 3 })).toEqual([]);

            // 只看当前上下文：旧行不在
            const live = store.searchBotMessages(botId, { includeRetired: false });
            expect(live.every((h) => !h.retired)).toBe(true);
            expect(live.some((h) => h.snippet.includes('压缩损耗'))).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe('097 迁移：jsonl 的活条目导进 bot_messages（u256）', () => {
    it('只导「最新 checkpoint + 之后的 append」，public→in / self→out / note→note', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'bm-'));
        const file = join(dir, 'diy.db');
        mkdirSync(join(dir, 'sessions'), { recursive: true });
        const lines = [
            // 老 checkpoint（内容已被下一份覆盖）：不该导
            {
                type: 'checkpoint',
                at: '2026-12-01T00:00:00+08:00',
                turn: 1,
                collapsed: 0,
                logSeqs: {},
                entries: [{ message: { role: 'user', content: 'old' }, origin: 'public', chat: 'r', seq: 1 }],
            },
            // 最新 checkpoint
            {
                type: 'checkpoint',
                at: '2026-12-02T00:00:00+08:00',
                turn: 2,
                collapsed: 0,
                logSeqs: { r: 5 },
                entries: [
                    { message: { role: 'user', content: '收到一句' }, origin: 'public', chat: 'r', seq: 5 },
                    { message: { role: 'user', content: '折叠说明' }, origin: 'note' },
                ],
            },
            // 之后的 append（本轮新产出）
            {
                type: 'append',
                at: '2026-12-02T00:01:00+08:00',
                entries: [
                    {
                        message: {
                            role: 'assistant',
                            content: [
                                { type: 'reasoning', text: '想一想' },
                                { type: 'text', text: '答' },
                            ],
                        },
                        origin: 'self',
                        turn: 2,
                    },
                ],
            },
        ];
        writeFileSync(
            join(dir, 'sessions', 'bot-1.jsonl'),
            lines.map((line) => JSON.stringify(line)).join('\n') + '\n',
        );

        const store = openStore(file);
        try {
            const rows = store.botMessagesOf('bot-1', Number.MAX_SAFE_INTEGER);
            expect(rows.map((row) => row.kind)).toEqual(['out', 'note', 'in']); // 新→旧
            const inRow = rows.find((row) => row.kind === 'in');
            expect(inRow?.source).toBe('r:5');
            // thinking 原样在表里（这是「jsonl 不再是唯一真源」的判据）
            const outRow = rows.find((row) => row.kind === 'out');
            expect(JSON.stringify(outRow?.message)).toContain('想一想');
        } finally {
            store.db.close();
        }
    });
});

describe('load 只读表（u257）', () => {
    it('删掉会话文件之后仍能载入 —— core 业务读取不再碰 jsonl', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'bm2-'));
        const file = join(dir, 'diy.db');
        const first = openStore(file);
        const journal = first.sessionJournal('bot-t');
        journal.append([out('我产出的')]);
        journal.recordIn?.([inbound('r1', 1, '我收到的')]);
        first.db.close();

        // 把文件（连同整个 sessions 目录）删掉：能载入 ⇒ 读的一定是表
        rmSync(join(dir, 'sessions'), { recursive: true, force: true });

        const second = openStore(file);
        try {
            const snapshot = second.sessionJournal('bot-t').load();
            expect(snapshot?.entries.map((entry) => entry.origin)).toEqual(['self', 'public']); // 落库顺序 = append 顺序
        } finally {
            second.db.close();
        }
    });

    it('压缩：老行标 retired_at（不删），活行只剩摘要 + 保留的尾巴', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'bm3-'));
        const store = openStore(join(dir, 'diy.db'));
        try {
            const journal = store.sessionJournal('bot-c');
            const outs = [out('一', 1), out('二', 1), out('三', 1), out('四', 2), out('五', 2)];
            journal.append(outs);
            // 压缩后的快照：一条压缩说明 + 最后一条
            journal.recordNote?.(note);
            journal.commit({ turn: 2, collapsed: 1, entries: [note, outs[4]!], logSeqs: {} });

            const db = store.db as unknown as {
                prepare: (sql: string) => { all: (...a: unknown[]) => unknown[]; get: (...a: unknown[]) => unknown };
            };
            const live = db
                .prepare('SELECT kind FROM agent_session_messages WHERE bot_id = ? AND retired_at IS NULL ORDER BY seq')
                .all('bot-c') as Array<{ kind: string }>;
            expect(live.map((row) => row.kind)).toEqual(['note', 'out']); // 压缩后摘要行在**开头**
            const retired = db
                .prepare('SELECT COUNT(*) AS n FROM agent_session_messages WHERE bot_id = ? AND retired_at IS NOT NULL')
                .get('bot-c') as { n: number };
            expect(retired.n).toBe(6); // 压缩是整份重写：6 条老行全部作废但**还在**（不定期删，不设 TTL）
        } finally {
            store.db.close();
        }
    });
});
