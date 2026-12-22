// seq-by-chat.test.ts —— 同一个 bot 在多个房间时，消息不能因为 seq 撞号被吞掉（2026-12-09）。
//
// 真事（房间「傻了：workflow UI优化」01a2511e）：人在那间说的三句话
// （「不要管干预状态，查一下今天 几号」「不要查tool，你在干啥忙活半天？」…）
// **一条都没进上下文**，模型只看得见它同时所在的两个 flow 房的指令 —— 于是一轮轮答非所问。
// 查下来不是模型的问题：
//
//   · 一个 bot 只有一份 session（`sessionJournalPath(dataRoot, botId)`），符合 2026-11-28 定稿
//     「每个 bot 只有一条 session」；
//   · 但 `TranscriptEntry.seq` 存的是**房间自己的**序号（每个房间都从 1 开始）；
//   · `hasInContext(seq)` 拿这个裸 seq 去 transcript 里比对 ⇒ 另一个房间的同号条目在，
//     就判「这句已经在我上下文里了」，`post()` 直接不把它当本轮 prompt。
//
// 定稿里其实写了这条（不变量 #4「进 session 的每条内容都带来源 {chatId, seq}」），
// 实现时只落了 seq。这个测试锁的就是「来源必须是（房间, 序号）这一对」。

import { describe, expect, it } from 'vitest';

import type { Chat } from '@diy-agent/agent';
import { makeChat, BOT_A } from './support/harness';

const HUMAN = { id: 'human:我', name: '我', color: '', role: 'human' as const };

/** 同一个 store 里另开一个房间（= 同一个 bot 被拉进另一个房） */
function chatSpec(id: string): Chat {
    return { id, type: 'project', data: { name: id }, botId: BOT_A.id };
}

describe('同一个 bot 在多个房间：seq 不能撞号（2026-12-09）', () => {
    it('两个房间各说一句（各自 seq 都是 1）→ 自己房那句必须进得了上下文', async () => {
        // 房间 A：说一句，bot 跑完一轮（这条 seq=1 进了 transcript / 水位）
        const a = await makeChat({ reply: () => '收到 A' });
        await a.chat.say({ text: 'A 房第一句', author: HUMAN });
        expect(a.runs).toHaveLength(1);

        // 房间 B：同一个 bot、同一个 store —— 它的这句也是 seq=1
        const b = await makeChat({ store: a.store, spec: chatSpec('chat:2'), reply: () => '收到 B' });
        await b.chat.say({ text: 'B 房第一句', author: HUMAN });
        expect(b.runs).toHaveLength(1);

        // 判据①：它真的看到了**自己房**那句话
        const seenB = JSON.stringify(b.seen[0] ?? []);
        expect(seenB).toContain('B 房第一句');
        // 判据②：同一个 bot 的跨房记忆仍在（一 bot 一 session 的定稿不许被这条修复推翻）
        expect(seenB).toContain('A 房第一句');
    });

    it('三个房间轮着说：每一轮都能看见自己房刚说的那句', async () => {
        const first = await makeChat({ reply: () => '收到 1' });
        await first.chat.say({ text: '第一房', author: HUMAN });

        const second = await makeChat({ store: first.store, spec: chatSpec('chat:2'), reply: () => '收到 2' });
        await second.chat.say({ text: '第二房', author: HUMAN });

        const third = await makeChat({ store: first.store, spec: chatSpec('chat:3'), reply: () => '收到 3' });
        await third.chat.say({ text: '第三房', author: HUMAN });

        const seenThird = JSON.stringify(third.seen[0] ?? []);
        expect(seenThird).toContain('第三房');
        expect(seenThird).toContain('第二房');
        expect(seenThird).toContain('第一房');
    });

    it('同一房间重启后回放：那句话不会因为水位算错而重复两遍', async () => {
        const h = await makeChat({ reply: () => '嗯' });
        await h.chat.say({ text: '只该出现一次', author: HUMAN });
        expect(h.runs).toHaveLength(1);

        // 重启（同一个 store 重新装配）→ 再说一句，回放不该把上一句再塞一遍
        const again = await h.rebuild();
        await again.chat.say({ text: '第二句', author: HUMAN });
        const seen = JSON.stringify(again.seen[0] ?? []);
        expect(seen).toContain('第二句');
        const occurrences = seen.split('只该出现一次').length - 1;
        expect(occurrences).toBe(1);
    });
});
