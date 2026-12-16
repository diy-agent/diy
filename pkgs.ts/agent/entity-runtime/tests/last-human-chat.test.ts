// last-human-chat.test.ts —— 钉住「只问一个时刻」这条路径（`unitsRemindState` 的取数口）。
//
// 为什么值得单独钉（2026-11-29）：这一层原来调 `itemsOf(chatId)` 把房间**全部**消息读出来
// 再逐条 JSON.parse，只为算「上一轮之后有没有人发言」。真库实测启动装配 4 秒里 4.1 秒是它
// （19 个有账本的房间 / 31082 条条目）。换成点查之后有两个会静默坏掉的点：
//   · 语义：必须只有「人说的 chat」算数（bot 的 chat / tool / notice / 系统条目都不算）
//   · 索引：查询计划必须走 items_chat_role —— 条件写法一改就退化成全表扫
//     （真库 9.6 万行 / 96MB，且**不会报错**，只是慢回启动期）
import { describe, expect, it } from 'vitest';

import { TEST_PROJECT_ID, openTestStore } from './test-store';
import type { Item } from '@diy-agent/agent';

const CHAT = 'task-abc';
const HUMAN = { id: 'human:我', name: '我', color: '#000', role: 'human' as const };
const BOT = { id: 'bot-a', name: '任务助手', color: '#111', role: 'bot' as const };

function chat(id: string, at: number, author: typeof HUMAN | typeof BOT): Item {
    return {
        id,
        seq: 0,
        order: 0,
        turn: 1,
        turnId: 'turn-1',
        at,
        status: 'done',
        author,
        type: 'chat',
        data: { text: id },
    };
}

function tool(id: string, at: number): Item {
    return {
        id,
        seq: 0,
        order: 0,
        turn: 1,
        turnId: 'turn-1',
        at,
        status: 'done',
        author: BOT,
        type: 'tool',
        data: { name: 'bash', args: { command: 'x' }, result: 'ok', state: 'ok' },
    } as unknown as Item;
}

describe('lastHumanChatAt', () => {
    it('取最后一条「人说的 chat」的时刻；bot / tool / notice 都不算', () => {
        const store = openTestStore(':memory:');
        store.appendItem(CHAT, chat('u1', 1_000, HUMAN));
        store.appendItem(CHAT, chat('u2', 2_000, BOT));
        store.appendItem(CHAT, tool('call-1', 3_000));
        store.appendItem(CHAT, chat('u3', 4_000, HUMAN));
        // 更晚的 bot 发言不该把水位往前推（判据是「人说过话没有」）
        store.appendItem(CHAT, chat('u4', 5_000, BOT));
        expect(store.lastHumanChatAt(CHAT)).toBe(4_000);
    });

    it('一条人话都没有 = 0（不是 -1、不是 undefined）', () => {
        const store = openTestStore(':memory:');
        expect(store.lastHumanChatAt('task-empty')).toBe(0);
        store.appendItem(CHAT, chat('u1', 1_000, BOT));
        expect(store.lastHumanChatAt(CHAT)).toBe(0);
    });

    it('别的房间的发言串不过来', () => {
        const store = openTestStore(':memory:');
        store.appendItem('task-a', chat('u1', 1_000, HUMAN));
        store.appendItem('task-b', chat('u2', 2_000, HUMAN));
        expect(store.lastHumanChatAt('task-a')).toBe(1_000);
        expect(store.lastHumanChatAt('task-b')).toBe(2_000);
    });

    it('查询计划走 chat_entries_chat_role 的 seek（退化成全表扫 = 启动期慢回 4 秒，且不报错）', () => {
        const store = openTestStore(':memory:');
        const plan = (
            store.db
                .prepare(
                    'EXPLAIN QUERY PLAN SELECT at FROM chat_entries ' +
                        'WHERE entity_id = ? ' +
                        "AND json_extract(item, '$.type') = 'chat' " +
                        "AND json_extract(item, '$.author.role') = 'human' " +
                        'ORDER BY seq DESC LIMIT 1',
                )
                .all(CHAT) as Array<{ detail: string }>
        )
            .map((row) => row.detail)
            .join(' | ');
        expect(plan).toContain('chat_entries_chat_role');
        expect(plan).not.toContain('SCAN chat_entries');
    });
});
