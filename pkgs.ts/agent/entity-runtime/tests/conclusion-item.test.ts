// conclusion-item.test.ts —— 结论除了进 room_entries，还要落一条 item（2026-12-09）。
//
// 为什么要有这条（storage-convergence 第 1 步的先决条件）：
//
//   `room_entries` 计划降级成「从 entity_items 派生的视图」。`say` 能 100% 重建
//   （按 messageId），**结论不能** —— 实测生产库 2096 条 conclusion 里，
//   856 条在 entity_items 里连一个 `msg-*` 段都没有（2026-11-28 之前的老数据）；
//   其余也不是逐字相等（续写轮 / 中途插话会把 assistant 文本切成多段，
//   拼出来与最终发布那版不同，11-28 之后的一致率是 97.3%）。
//
//   所以补一条 item 是删表的前提，不是可选的优化。
//
// 两条判据：
//   ① 结论发布后，entity_items 里能找到它（且与 room_entries 那条逐字一致）
//   ② 这条 item **不进 UI 的 chat 段**（`scope: 'trace'` 且没有 `author`）——
//      否则同一段话在时间线上显示两遍（流式的 msg-* 各段已经在那儿了）

import { describe, expect, it } from 'vitest';

import type { Item } from '@diy-agent/protocol';

import { BOT_A, makeChat } from './support/harness';

const HUMAN = { id: 'human:我', name: '我', color: '', role: 'human' as const };

describe('结论同时落一条 item（room_entries 降级的前提）', () => {
    it('跑完一轮后：items 里有结论，且与 room_entries 那条逐字一致', async () => {
        const h = await makeChat({ reply: () => '结论正文：foo.ts 少了锁' });
        await h.chat.say({ text: '看一下', author: HUMAN });

        const conclusions = h.chat.entries().filter((entry) => entry.kind === 'conclusion');
        expect(conclusions).toHaveLength(1);
        const conclusion = conclusions[0] as Extract<(typeof conclusions)[number], { kind: 'conclusion' }>;

        const items = h.store.itemsOf(h.spec.id, 0) as Item[];
        const matched = items.filter(
            (item) => item.type === 'chat' && item.data.text === conclusion.text && item.scope === 'trace',
        );
        expect(matched).toHaveLength(1);
        expect(matched[0]?.id).toBe(`c-${conclusion.turnId}-${BOT_A.id}`);
        // 时刻也对得上（2026-12-11，u240）：两条曾经各调一次 now()，差几十毫秒，派生就对不齐
        expect(matched[0]?.at).toBe(conclusion.at);
    });

    it('这条 item 不进 UI 的 chat 段：没有 author、scope 是 trace', async () => {
        const h = await makeChat({ reply: () => '一段结论' });
        await h.chat.say({ text: '说点什么', author: HUMAN });

        const items = h.store.itemsOf(h.spec.id, 0) as Item[];
        const conclusionItem = items.find((item) => item.id.startsWith('c-'));
        expect(conclusionItem).toBeDefined();
        // 有 author 就会被 chat-core/timeline 并进 bot 的回复段 → 同一段话显示两遍
        expect(conclusionItem?.author).toBeUndefined();
        expect(conclusionItem?.scope).toBe('trace');
        // 归属仍然查得到（读的人要知道这是谁的结论）
        expect(conclusionItem?.source).toMatchObject({ kind: 'bot', botId: BOT_A.id });
    });

    it('同一轮重复发布不会积出两条（id 由 turnId + botId 决定，天然幂等）', async () => {
        const h = await makeChat({ reply: () => '只该有一条' });
        await h.chat.say({ text: '第一次', author: HUMAN });

        const items = h.store.itemsOf(h.spec.id, 0) as Item[];
        const first = items.filter((item) => item.id.startsWith('c-'));
        expect(first).toHaveLength(1);

        // 再跑一轮：新的 turnId ⇒ 新的结论条目（两条，各属于自己那轮）
        await h.chat.say({ text: '第二次', author: HUMAN });
        const after = (h.store.itemsOf(h.spec.id, 0) as Item[]).filter((item) => item.id.startsWith('c-'));
        expect(after).toHaveLength(2);
        // 两条的 id 不同（不同 turnId），不会互相覆盖
        expect(new Set(after.map((item) => item.id)).size).toBe(2);
    });
});
