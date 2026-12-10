// deliveries-derive.test.ts —— `deliveries` 表 ↔ `delivery.*` 事件派生 的对账（u234 第 3 步）。
//
// 为什么这条测试重要：第 4 步要把读端切到派生、然后 `DROP TABLE deliveries`。
// 切之前必须证明「派生出来的记录 = 表里的那一行」—— 尤其是 `text` / `mode` / `turn` /
// `turn_id` 这四个字段：它们是「这条消息到底喂进了哪一轮」的全部证据，掉了不会报错，
// 只会在某次重启恢复投递时悄悄少一句话。

import { describe, expect, it } from 'vitest';

import { openTestStore } from './test-store';

/** 造一个房间身份（`events.subject` 有外键，实体不在事件就写不进去） */
const roomOf = (store: ReturnType<typeof openTestStore>, id = 'r1'): string => {
    store.saveProject({ id, name: id, workspace: null });
    return id;
};

describe('投递：表 ↔ 事件派生对账', () => {
    it('一条投递走完 pending → working → delivered，派生与表逐字段相等', () => {
        const store = openTestStore(':memory:');
        const roomId = roomOf(store);

        store.setDelivery({
            roomId,
            messageId: 'm-1',
            botId: 'b1',
            state: 'pending',
            text: '这一句的原文',
            mode: 'human',
            turn: 7,
            turnId: 'turn-1',
        });
        store.setDelivery({ roomId, messageId: 'm-1', botId: 'b1', state: 'working' });
        store.setDelivery({ roomId, messageId: 'm-1', botId: 'b1', state: 'delivered' });

        const table = store.deliveryRecordsOf(roomId);
        const derived = store.derivedDeliveryRecordsOf(roomId);
        expect(derived).toEqual(table);

        // 正文 / 发言人 / 轮次是**第一次写入**时带的值：后两次推进没传，不能因此丢
        expect(derived[0]).toMatchObject({
            messageId: 'm-1',
            botId: 'b1',
            state: 'delivered',
            text: '这一句的原文',
            mode: 'human',
            turn: 7,
            turnId: 'turn-1',
        });
    });

    it('失败与取消也折得出来；同一句话给两个成员是两行', () => {
        const store = openTestStore(':memory:');
        const roomId = roomOf(store);

        store.setDelivery({ roomId, messageId: 'm-1', botId: 'b1', state: 'failed' });
        store.setDelivery({ roomId, messageId: 'm-1', botId: 'b2', state: 'cancelled' });
        store.setDelivery({ roomId, messageId: 'm-2', botId: 'b1', state: 'delivered' });

        const derived = store.derivedDeliveryRecordsOf(roomId);
        expect(derived.map((row) => `${row.messageId}/${row.botId}=${row.state}`).sort()).toEqual([
            'm-1/b1=failed',
            'm-1/b2=cancelled',
            'm-2/b1=delivered',
        ]);
        expect(derived.map((row) => row.state).sort()).toEqual(
            store
                .deliveryRecordsOf(roomId)
                .map((row) => row.state)
                .sort(),
        );
    });

    it('prune 清掉正文之后，两边的差异只剩 text —— 这是第 4 步必须处理的那一处', () => {
        const store = openTestStore(':memory:');
        const roomId = roomOf(store);
        store.setDelivery({ roomId, messageId: 'm-1', botId: 'b1', state: 'delivered', text: '老正文' });

        const raw = (store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => unknown } } }).db;
        const now = Date.now();
        const day = 24 * 60 * 60 * 1000;
        raw.prepare('UPDATE deliveries SET updated_at = ?').run(now - 10 * day);
        const { cleared } = store.pruneDeliveries({ clearTextBefore: now - 7 * day, dropBefore: now - 30 * day });
        expect(cleared).toBe(1);

        // 表里正文没了（保留期到了），事件里还在 —— 事件流是 append-only，不删事实
        expect(store.deliveryRecordsOf(roomId)[0]?.text).toBeUndefined();
        expect(store.derivedDeliveryRecordsOf(roomId)[0]?.text).toBe('老正文');
    });
});
