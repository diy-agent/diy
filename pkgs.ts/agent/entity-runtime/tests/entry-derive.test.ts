// entry-derive.test.ts —— 公共日志从 items 派生（u240）。
//
// 判据一句话：`u-*`（say）与 `c-*`（结论）的 chat item 就是日志，`msg-*`（bot 轮内产出）不是。
// 这条钉住「派生出来的条目长什么样」，以及对账里发现的**顺序**规则：按 item 的 `seq`，不按 `at`。

import { describe, expect, it } from 'vitest';

import { entriesFromItems } from '../src/timeline-log';

type ChatItem = {
    id: string;
    seq: number;
    at: number;
    turn?: number;
    turnId: string;
    type: 'chat';
    status: 'done';
    author?: { id: string; name: string; color: string; role: 'human' | 'bot' | 'system' };
    source?: { kind: 'bot'; botId: string; label?: string };
    data: { text: string };
};

const item = (patch: Partial<ChatItem> & { id: string; seq: number; at: number; text: string }): ChatItem => ({
    type: 'chat',
    status: 'done',
    turnId: 'turn-1',
    author: { id: 'human:我', name: '我', color: '#999', role: 'human' },
    data: { text: patch.text },
    ...patch,
});

describe('entriesFromItems（u240：一份日志、两种投影）', () => {
    it('say 与结论都从 items 来，bot 轮内产出（msg-*）不进日志', () => {
        const entries = entriesFromItems([
            item({ id: 'u-1', seq: 1, at: 10, text: '跑一下' }),
            item({ id: 'msg-t#1', seq: 2, at: 20, text: '这是 bot 的轮内产出' }),
            item({
                id: 'c-turn-1-room:1',
                seq: 3,
                at: 30,
                text: '做完了',
                author: { id: 'room:1', name: 'diy', color: '#111', role: 'bot' },
                source: { kind: 'bot', botId: 'room:1', label: 'diy' },
            }),
        ] as never);

        expect(entries.map((entry) => entry.kind)).toEqual(['say', 'conclusion']);
        expect(entries[0]).toMatchObject({ kind: 'say', messageId: 'u-1', text: '跑一下', seq: 1 });
        expect(entries[1]).toMatchObject({ kind: 'conclusion', botId: 'room:1', name: 'diy', text: '做完了', seq: 2 });
    });

    it('scope:trace 的 say 不进日志（迁移 084 标的早期孤儿条目），结论不受影响', () => {
        const entries = entriesFromItems([
            item({ id: 'u-1', seq: 1, at: 10, text: '这句进过日志' }),
            { ...item({ id: 'u-2', seq: 2, at: 20, text: '这句从没进过日志' }), scope: 'trace' },
            item({
                id: 'c-turn-1-room:1',
                seq: 3,
                at: 30,
                text: '结论照旧进',
                source: { kind: 'bot', botId: 'room:1', label: 'diy' },
            }),
        ] as never);
        expect(entries.map((entry) => entry.text)).toEqual(['这句进过日志', '结论照旧进']);
        // 房内号连续（trace 的那条没有占号）
        expect(entries.map((entry) => entry.seq)).toEqual([1, 2]);
    });

    it('结论带上 workflow（反查「这条结论是哪一步的」靠它）', () => {
        const entries = entriesFromItems([
            item({ id: 'u-1', seq: 1, at: 10, text: '开始' }),
            {
                ...item({ id: 'c-turn-1-room:1', seq: 2, at: 20, text: '这一步完了' }),
                source: { kind: 'bot', botId: 'room:1', label: 'diy' },
                workflow: { runId: 'fl-1', unitId: 'u1', nodeId: 'review' },
            },
        ] as never);
        expect(entries[1]).toMatchObject({
            kind: 'conclusion',
            workflow: { runId: 'fl-1', unitId: 'u1', nodeId: 'review' },
        });
    });

    it('顺序按出现顺序（order 优先，缺 order 的按 at 插值）：结论的 at 可能早于前一句话', () => {
        const entries = entriesFromItems([
            item({ id: 'u-1', seq: 1, at: 10, text: '第一句' }),
            item({ id: 'u-2', seq: 2, at: 20, text: '第二句' }),
            item({
                id: 'c-turn-1-room:1',
                seq: 3,
                at: 5, // 早于两句，但它是最后落的
                text: '结论',
                source: { kind: 'bot', botId: 'room:1', label: 'diy' },
            }),
        ] as never);
        expect(entries.map((entry) => entry.text)).toEqual(['第一句', '第二句', '结论']);
        expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    });
});
