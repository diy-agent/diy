// store-item-narrow.test.ts —— 读条目时**别把整房都 JSON.parse 一遍**（u248）。
//
// 两条钉住：
//   · `chatEntries()` 只认 `type: 'chat'`（工具条目占生产库 2/3，以前每次造 actor 白解析几百 MB）；
//   · `maxOrderTurnOf()` 与「把条目全读出来再取 max」逐字相等（它替掉了 `ensureInit` 的全表扫描）。

import { describe, expect, it } from 'vitest';

import { openStore } from '../src/db';

const chat = (id: string, seq: number, order: number, turn: number, text: string): Record<string, unknown> => ({
    id,
    seq,
    at: 1000 + seq,
    order,
    turn,
    turnId: `turn-${String(turn)}`,
    type: 'chat',
    status: 'done',
    data: { text },
});

const tool = (id: string, seq: number, order: number, turn: number): Record<string, unknown> => ({
    id,
    seq,
    at: 1000 + seq,
    order,
    turn,
    turnId: `turn-${String(turn)}`,
    type: 'tool',
    status: 'done',
    data: { text: '' },
});

describe('条目读取只碰该碰的行（u248）', () => {
    it('chatEntries 与「全量派生」结果一致，且工具条目不影响它', async () => {
        const store = openStore(':memory:');
        const chatId = 'task:t1';
        store.appendItem(chatId, chat('u-1', 0, 1, 1, '第一句') as never);
        store.appendItem(chatId, tool('tool-1', 1, 2, 1) as never);
        store.appendItem(chatId, chat('c-turn-1-bot', 2, 3, 1, '结论') as never);

        const entries = store.chatEntries(chatId);
        expect(entries.map((entry) => entry.text)).toEqual(['第一句', '结论']);
        store.db.close();
    });

    it('maxOrderTurnOf 与全量取 max 相等', async () => {
        const store = openStore(':memory:');
        const chatId = 'task:t2';
        store.appendItem(chatId, chat('u-1', 0, 1, 1, 'a') as never);
        store.appendItem(chatId, tool('tool-1', 1, 9, 4) as never);
        store.appendItem(chatId, chat('u-2', 2, 5, 2, 'b') as never);

        const all = store.itemsOf(chatId, 0);
        const expected = all.reduce(
            (acc, item) => ({
                order: Math.max(acc.order, item.order ?? 0),
                turn: Math.max(acc.turn, item.turn ?? 0),
            }),
            { order: 0, turn: 0 },
        );
        expect(store.maxOrderTurnOf(chatId)).toEqual(expected);
        store.db.close();
    });

    it('空房间：两个最大值都是 0（不抛）', async () => {
        const store = openStore(':memory:');
        expect(store.maxOrderTurnOf('task:none')).toEqual({ order: 0, turn: 0 });
        expect(store.chatEntries('task:none')).toEqual([]);
        store.db.close();
    });
});
