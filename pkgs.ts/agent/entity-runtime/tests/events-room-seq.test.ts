// events-room-seq.test.ts —— 事件的「房内序号」（2026-12-10，重构步 A）。
//
// 为什么它重要：`events.seq` 是全局 rowid（跨房共享一个序列），而「这间房里谁先谁后」
// 只能按房算 —— `saved.logSeqs` / `hasInContext(room, seq)` 要的正是后者。以前这个号
// 只存在于 `room_entries.seq`（一张正在降级的投影表），现在事件流自己持有。

import { describe, expect, it } from 'vitest';

import { openTestStore } from './test-store';

/** 造一个领域身份（`events.subject` 有外键） */
const domainOf = (store: ReturnType<typeof openTestStore>, id: string): string => {
    store.saveProject({ id, name: id, workspace: null });
    return id;
};

describe('事件的房内序号（room_seq）', () => {
    it('同一领域从 1 递增，不同领域各数各的', () => {
        const store = openTestStore(':memory:');
        const a = domainOf(store, 'proj:a');
        const b = domainOf(store, 'proj:b');

        store.appendEvent({ event: 'x.first', subject: a });
        store.appendEvent({ event: 'x.second', subject: a });
        store.appendEvent({ event: 'x.first', subject: b });
        store.appendEvent({ event: 'x.third', subject: a });

        // `eventsOf` 新→旧，所以倒过来就是写入顺序
        expect(store.eventsOf(a).map((row) => row.roomSeq).sort((x, y) => x - y)).toEqual([1, 2, 3]);
        expect(store.eventsOf(b).map((row) => row.roomSeq)).toEqual([1]);
        // 全局 seq 仍是一个跨房共享的序列（审计用），与房内号不是一回事
        expect(store.eventsOf(a)[0]?.seq).toBeGreaterThan(store.eventsOf(a)[0]?.roomSeq ?? 0);
    });

    it('账本 / 日志 / 投递 都走同一个分号器（提问不再进事件流）', () => {
        const store = openTestStore(':memory:');
        const room = domainOf(store, 'proj:r');

        // 日志 2026-12-12（u252）起不再进事件流，也就不占房内序号 —— 这里只写一条日志作对照
        store.appendJournal(room, { kind: 'progress', text: '记了一笔' });
        store.appendEvent({ event: 'custom.event', subject: room });
        store.setDelivery({ roomId: room, messageId: 'm-1', botId: 'b1', state: 'failed' });
        // 提问是状态（`asks` 表），2026-12-11 起不写事件 —— 所以这里只有三条
        store.putAsk({
            askId: 'ask-1',
            entityId: room,
            at: Date.now(),
            request: { askId: 'ask-1', questions: [] } as never,
            state: 'pending',
        });

        const seqs = store.eventsOf(room).map((row) => row.roomSeq).sort((x, y) => x - y);
        // 两条事件（自造 + 投递失败）各占一个号，连续无洞；日志不占号
        expect(seqs).toEqual([1, 2]);
    });
});
