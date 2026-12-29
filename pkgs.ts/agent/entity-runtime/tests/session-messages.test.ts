// session-messages.test.ts —— `chat.sessionMessages` 的读取函数（2026-12-20 u37）。
//
// 给「原始消息」页签用：按轮取模型真正读到的每条 message —— 字符串 content 原样（YAML 不改），
// 数组 content 铺成 JSON；已折叠（retired）旧行默认不返回；按轮区间可控。

import { describe, expect, it } from 'vitest';

import { historyRawMessages } from '../src/history';
import { openTestStore, seedBot } from './test-store';

function seed(): { store: ReturnType<typeof openTestStore>; chatId: string } {
    const store = openTestStore(':memory:');
    const chatId = 'task-raw-1';
    const botId = 'bot-raw-1';
    seedBot(store, { id: botId, type: 'project', domainId: chatId });
    const insert = store.db.prepare(
        'INSERT INTO agent_session_messages (bot_id, at, turn, kind, message, meta, retired_at) VALUES (?,?,?,?,?,?,?)',
    );
    const add = (at: number, turn: number, message: unknown, meta: unknown, retired: number | null = null): void => {
        insert.run(botId, at, turn, 'out', JSON.stringify(message), JSON.stringify(meta), retired);
    };
    add(
        1000,
        1,
        {
            role: 'user',
            content: 'chat:\n  - from: "human:我"\n    text: "@1 看下"\n    mentions:\n      - kind: task\n        number: 1',
        },
        { origin: 'public', envelope: { chat: [{ from: 'human:我', text: '@1 看下' }] } },
    );
    add(1001, 1, { role: 'user', content: 'vars:\n  self: {}' }, { origin: 'self' });
    add(
        1002,
        2,
        { role: 'assistant', content: [{ type: 'reasoning', text: '想一下' }, { type: 'text', text: '好' }] },
        { origin: 'self' },
    );
    add(1003, 2, { role: 'user', content: 'notify:\n  - kind: event' }, { origin: 'self' }, 9999);
    return { store, chatId };
}

describe('historyRawMessages', () => {
    it('按轮取原文：字符串 content 原样，数组 content 铺成 pretty JSON', async () => {
        const { store, chatId } = seed();
        const result = historyRawMessages(store.db, { id: chatId, turns: 3 });
        expect(result.turns).toEqual([1, 2]);
        // retired 行默认不返回（第 2 轮只剩 assistant 一条）
        expect(result.rows.map((row) => row.turn)).toEqual([1, 1, 2]);
        expect(result.rows[0]?.content).toContain('mentions:');
        expect(result.rows[0]?.raw).toContain('"role":"user"');
        expect(result.rows[0]?.envelope).toEqual({ chat: [{ from: 'human:我', text: '@1 看下' }] });
        expect(result.rows[0]?.origin).toBe('public');
        expect(result.rows[2]?.role).toBe('assistant');
        expect(result.rows[2]?.content).toContain('"type": "reasoning"');
        store.db.close();
    });

    it('includeRetired 打开时连已折叠旧行也返回，并带 retired 标记', async () => {
        const { store, chatId } = seed();
        const result = historyRawMessages(store.db, { id: chatId, turns: 3, includeRetired: true });
        expect(result.rows).toHaveLength(4);
        expect(result.rows[3]?.retired).toBe(true);
        store.db.close();
    });

    it('turns 限制只取最近几轮；turnFrom / turnTo 区间也可用', async () => {
        const { store, chatId } = seed();
        expect(historyRawMessages(store.db, { id: chatId, turns: 1 }).turns).toEqual([2]);
        expect(historyRawMessages(store.db, { id: chatId, turnFrom: 1, turnTo: 1 }).turns).toEqual([1]);
        store.db.close();
    });
});
