// events-frozen.test.ts —— 事件流**停写**的守卫（2026-12-12，u254）。
//
// 为什么要有它：`events` 的写入口已经删除（日志 → `journal`、账本档案 → `unit_events`、
// 提问 → `asks`、投递终态 → `deliveries.state`），但「删了写入口」这件事只靠一次 review
// 是守不住的 —— 下一个人加功能时随手 `db.prepare('INSERT INTO events …')`，事件流就悄悄复活。
//
// 这里用**行为**钉住（不是搜源码）：跑一遍正常操作（日志 / 投递失败 / 账本 / 房间删除），
// 断言 `events` 一行都没长 —— 迁移 101（u271）之后这张表本身也不存在了，所以判据是
// `eventsRowCount(store) === 0`（表不在 = 0 行，表还在时数行数）。
import { describe, expect, it } from 'vitest';
import { TEST_PROJECT_ID, eventsRowCount, openTestStore } from './test-store';
import type { Room } from '../src/types';

const room: Room = {
    id: 'task-frozen',
    type: 'task',
    data: { title: '停写验证', status: 'open', projectId: TEST_PROJECT_ID },
    members: [{ botId: 'b1' }],
};

const countOf = (store: ReturnType<typeof openTestStore>, table: string): number =>
    (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('事件流停写（u254）', () => {
    it('日志 / 投递失败 / 账本档案都落各自的表，events 一行不长', () => {
        const store = openTestStore(':memory:');
        store.saveRoom(room);

        store.appendJournal(room.id, { kind: 'decision', text: '定了：事件流不再写' });
        store.appendUnitEvent({ taskId: room.id, event: 'task.unit.added', data: { unit: 'u1' } });
        store.setDelivery({ roomId: room.id, messageId: 'm-1', botId: 'b1', state: 'failed' });
        store.setDelivery({ roomId: room.id, messageId: 'm-1', botId: 'b1', state: 'cancelled' });

        // 各自的真源都在
        expect(store.journalOf(room.id)).toHaveLength(1);
        expect(store.unitEventsOf(room.id)).toHaveLength(1);
        expect(store.listDeliveries(room.id)).toHaveLength(1);
        // 事件流：一条都没有（u271 起表也没了）
        expect(eventsRowCount(store)).toBe(0);
    });

    it('删房间会连带清掉日志与账本档案（没有级联可依赖，得逐张点名）', () => {
        const store = openTestStore(':memory:');
        store.saveRoom(room);
        store.appendJournal(room.id, { kind: 'progress', text: 'x' });
        store.appendUnitEvent({ taskId: room.id, event: 'task.unit.added', data: { unit: 'u1' } });

        store.deleteRoom(room.id);
        expect(countOf(store, 'journal')).toBe(0);
        expect(countOf(store, 'unit_events')).toBe(0);
    });
});
