// bot-messages.test.ts —— bot 上下文落表（2026-12-12，u256）。
//
// 这张表是 **BotSession 的真源**（将来 `load()` 只读它）：`in` 收到的 / `out` 产出的（含
// thinking、工具往返）/ `note` 压缩占位。所以这里钉三件事：
//   ① 三种 kind 都落得进去，`source` 幂等（崩溃重投不会多一行）；
//   ② 接线是对的 —— 走 `journal.append` / `recordIn` / `recordNote` 就会进表（不是只有 store 方法能用）；
//   ③ 删房间会连它一起清掉（一房一 bot 之后 bot id = 房间 id）。
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openStore } from '../src/db';
import { openTestStore } from './test-store';
import type { TranscriptEntry } from '../src/compaction';
import type { Room } from '../src/types';

const out = (text: string, turn = 1): TranscriptEntry => ({
    message: { role: 'assistant', content: [{ type: 'text', text }] },
    origin: 'self',
    turn,
});
const inbound = (room: string, seq: number, text: string): TranscriptEntry => ({
    message: { role: 'user', content: text },
    origin: 'public',
    room,
    seq,
});
const note: TranscriptEntry = {
    message: { role: 'user', content: 'notify:\n  - kind: compact\n    summary: "更早的 3 条已折叠"' },
    origin: 'note',
};

const room: Room = {
    id: 'task-bm',
    type: 'task',
    data: { title: '上下文落表', status: 'open', projectId: 'proj:test' },
    members: [{ botId: 'task-bm' }],
};

describe('bot_messages（u256）', () => {
    it('三种 kind 都落得进去，按 seq 顺序读回来', () => {
        const store = openTestStore(':memory:');
        store.appendBotMessages('b1', 'in', [{ message: { role: 'user', content: '到了' }, room: 'r', seq: 7 }]);
        store.appendBotMessages('b1', 'out', [{ message: { role: 'assistant', content: '收到' }, turn: 2 }]);
        store.appendBotMessages('b1', 'note', [{ message: { role: 'user', content: '折叠说明' } }]);

        const rows = store.botMessagesOf('b1');
        expect(rows.map((row) => row.kind)).toEqual(['note', 'out', 'in']); // 新→旧
        expect(rows.at(-1)?.source).toBe('r:7'); // `in` 的幂等键 = 上游 id
        expect(rows[1]?.turn).toBe(2);
        expect(rows[0]?.source).toBeNull(); // 只有 `in` 带 source
    });

    it('`in` 按 source 幂等：同一条重投两次只有一行', () => {
        const store = openTestStore(':memory:');
        const entry = { message: { role: 'user', content: '一样的一句' }, room: 'r', seq: 9 };
        store.appendBotMessages('b1', 'in', [entry]);
        store.appendBotMessages('b1', 'in', [entry]);
        // messageId 优先（有 item id 时用它，seq 只是兜底）
        store.appendBotMessages('b1', 'in', [{ ...entry, seq: 10, messageId: 'u-42' }]);
        store.appendBotMessages('b1', 'in', [{ ...entry, seq: 10, messageId: 'u-42' }]);

        const rows = store.botMessagesOf('b1');
        expect(rows).toHaveLength(2);
        expect(rows.map((row) => row.source).sort()).toEqual(['r:9', 'u-42']);
    });

    it('接线：journal.append / recordIn / recordNote 都落表（这是 session 真正走的路）', () => {
        const store = openTestStore(':memory:');
        const journal = store.sessionJournal('bot-x');
        journal.append([out('我产出的')]);
        journal.recordIn?.([inbound('r1', 3, '我收到的')]);
        journal.recordNote?.(note);

        const rows = store.botMessagesOf('bot-x');
        expect(rows.map((row) => row.kind)).toEqual(['note', 'in', 'out']);
    });

    it('删房间连带清掉它的上下文（bot id = 房间 id）', () => {
        const store = openTestStore(':memory:');
        store.saveRoom(room);
        store.appendBotMessages(room.id, 'out', [{ message: { role: 'assistant', content: 'x' } }]);
        expect(store.botMessagesOf(room.id)).toHaveLength(1);

        store.deleteRoom(room.id);
        expect(store.botMessagesOf(room.id)).toEqual([]);
    });
});

describe('097 迁移：jsonl 的活条目导进 bot_messages（u256）', () => {
    it('只导「最新 checkpoint + 之后的 append」，public→in / self→out / note→note', () => {
        const dir = mkdtempSync(join(tmpdir(), 'bm-'));
        const file = join(dir, 'diy2.db');
        mkdirSync(join(dir, 'sessions'), { recursive: true });
        const lines = [
            // 老 checkpoint（内容已被下一份覆盖）：不该导
            {
                type: 'checkpoint',
                at: '2026-12-01T00:00:00+08:00',
                turn: 1,
                collapsed: 0,
                logSeqs: {},
                entries: [{ message: { role: 'user', content: 'old' }, origin: 'public', room: 'r', seq: 1 }],
            },
            // 最新 checkpoint
            {
                type: 'checkpoint',
                at: '2026-12-02T00:00:00+08:00',
                turn: 2,
                collapsed: 0,
                logSeqs: { r: 5 },
                entries: [
                    { message: { role: 'user', content: '收到一句' }, origin: 'public', room: 'r', seq: 5 },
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
        writeFileSync(join(dir, 'sessions', 'bot-1.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');

        const store = openStore(file);
        try {
            const rows = store.botMessagesOf('bot-1');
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
