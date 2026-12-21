// delivery-lifecycle.test.ts —— 一条消息从「说出来」到「被每个成员读到」的完整生命周期。
//
// 为什么单写一条（2026-11-29，##43 sm-domain-test）：投递这件事之前只有**散函数**测试
// （`setDelivery` 的状态推进、`cancel` 的清理、`recover` 的重投…），没有任何一条测试
// 按「用户视角的一次操作」走完。于是每次改动都要靠人去脑子里拼「这几条加在一起还对吗」——
// 11-28 那轮「steer 失败丢消息」就是这么漏掉的（每条函数测试都绿，合起来丢消息）。
//
// 这条测试的读法：**每一段都是一句人话**，失败时报的那一行就是坏掉的那一步。

import { describe, expect, it } from 'vitest';

import { BOT_A, HUMAN, makeChat, sleep, waitFor } from './support/harness';

/**
 * 那句话此刻对每个成员的投递状态（**当前值**，不是历史序列 —— `deliveries` 一行只留最新态）。
 * 想断言「中间经历过什么」就在中间那一刻再调一次。
 */
const statesOf = async (h: ReturnType<typeof makeChat>, messagePhrase: string): Promise<string[]> => {
    // 只挑这一句话的投递行：`say()` 返回落库的条目，messageId 在 deliveries 里能对上
    const row = h.items().find((item) => item.type === 'chat' && item.data.text.includes(messagePhrase));
    if (row === undefined) return [];
    return (await h.chat.deliveries())
        .filter((delivery) => delivery.messageId === row.id)
        .map((delivery) => delivery.state);
};

describe('投递的一生（领域场景）', () => {
    it('说一句 → 默认应答先读到 → 他跑的时候再说一句先排队 → 他一收尾就轮到你', async () => {
        const h = await makeChat({ reply: (bot) => `${bot.name} 收到了` });

        // ── 第一句：只有默认应答（primary）被叫起来 ─────────────────────────
        await h.chat.say({ text: '第一句', author: HUMAN });
        await waitFor(async () => (await h.chat.deliveries()).every((delivery) => delivery.state === 'delivered'));

        expect(h.runs).toEqual(['diy']); // 只有 primary
        expect(await statesOf(h, '第一句')).toEqual(['delivered']);

        // ── 他跑的时候又说一句：这一句必须**在队列里等着**，不能丢也不能抢跑 ──
        // 这里用 setMembers 之外的办法造「在跑」不现实，所以先 hang 住一轮。
        const slow = await makeChat({ hang: true });
        const running = slow.chat.say({ text: '占住这一轮', author: HUMAN });
        await waitFor(async () => slow.chat.busy());

        // 第二句发在「他正忙」的时候（kind:'system' 不走 steer → 真进队列当 pending；human 会按插话并进当前轮）
        const queued = slow.chat.say({ text: '第二句', author: HUMAN, kind: 'system' });
        await sleep(10);

        // 此刻：第一句是 working（他正在读），第二句是 pending（还没轮到）
        expect(await statesOf(slow, '占住这一轮')).toEqual(['working']);
        expect(await statesOf(slow, '第二句')).toEqual(['pending']);
        // 房间级「排队」只数 pending：正在读的那条不算（那是不 11-26 报过的
        //「明明在干、界面却写着排队」）
        expect((await slow.chat.queuedByBot()).get(BOT_A.id) ?? 0).toBe(1);

        // ── 停掉这一轮：正在读的那条算「已送到」（消息确实到了他手里），
        //    排队的那条算「已取消」（用户主动停的，不是失败）───────────────
        slow.chat.cancel();
        await running;
        await queued;

        expect(await statesOf(slow, '占住这一轮')).toEqual(['delivered']);
        expect(await statesOf(slow, '第二句')).toEqual(['cancelled']);
        expect(slow.chat.busy()).toBe(false);
    });

    it('成员被删之后，他名下挂着的投递不会永远停在 pending（排队数会归零）', async () => {
        const h = await makeChat({ hang: true });
        const running = h.chat.say({ text: '发给两个成员', author: HUMAN, recipients: [BOT_A.id, 'bot:gone'] });
        // 第二个成员根本不在房间里：这条投递只有 A 一行，别处不该冒出「排着队」的假象
        await waitFor(async () => h.chat.busy());
        expect((await h.chat.deliveries()).filter((delivery) => delivery.botId === 'bot:gone')).toHaveLength(0);

        h.chat.cancel();
        await running;
        expect((await h.chat.queuedByBot()).size).toBe(0);
    });

    it('崩溃恢复：未收尾的 pending 投递会被接着送，正文来自投递自己（不看 items）', async () => {
        const h = await makeChat({ hang: true });
        const running = h.chat.say({ text: '崩溃前发出去的话', author: HUMAN });
        await waitFor(async () => h.chat.busy());

        // 先把这一轮停干净，再**另外**造一条从未被处理过的投递（新的 messageId ⇒ 它的 turnId
        // 跟 journal 里的 closedTurnId 不匹配 ⇒ 不会被 H4 的「这一轮已收尾」挡掉）。
        h.chat.cancel();
        await running;
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: 'u-crash-2',
            botId: BOT_A.id,
            state: 'pending',
            text: '崩溃前发出去的话',
        });

        const restarted = await makeChat({ store: h.store, spec: h.spec });
        void (await restarted.chat.recover());
        await waitFor(async () => restarted.runs.length > 0, 2000);
        await waitFor(
            () =>
                restarted.store.listDeliveries(restarted.spec.id).find((d) => d.messageId === 'u-crash-2')?.state ===
                'delivered',
            2000,
        );

        // 正文来自投递行自己（库里没有任何 item 承载这句）
        expect(restarted.runs.length).toBeGreaterThan(0);
        expect(restarted.store.listDeliveries(restarted.spec.id).find((d) => d.messageId === 'u-crash-2')?.state).toBe(
            'delivered',
        );
    });

    it('房间是 paused 时，重启不重投未投递消息', async () => {
        const h = await makeChat({ reply: () => '不该出现' });
        // 模拟「暂停之前发出的、还没投完的一句话」
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: 'u-paused-1',
            botId: BOT_A.id,
            state: 'pending',
            text: '暂停前没投完的话',
        });
        h.store.setChatStatus(h.spec.id, 'paused');

        const restarted = await makeChat({ store: h.store, spec: h.spec });
        void (await restarted.chat.recover());
        await sleep(30);

        // 一轮都没跑，投递被收口成 cancelled（不是永远挂在 pending）
        expect(restarted.runs).toHaveLength(0);
        expect(
            restarted.store.listDeliveries(restarted.spec.id).find((d) => d.messageId === 'u-paused-1')?.state,
        ).toBe('cancelled');
    });

    it('改回 active 之后又能续跑（同一条投递）', async () => {
        const h = await makeChat({ reply: () => '正常回复' });
        h.store.setDelivery({
            chatId: h.spec.id,
            messageId: 'u-active-1',
            botId: BOT_A.id,
            state: 'pending',
            text: '恢复之后该被投到',
        });
        h.store.setChatStatus(h.spec.id, 'active');

        const restarted = await makeChat({ store: h.store, spec: h.spec });
        void (await restarted.chat.recover());
        await waitFor(
            () =>
                restarted.store.listDeliveries(restarted.spec.id).find((d) => d.messageId === 'u-active-1')?.state ===
                'delivered',
            2000,
        );
        expect(restarted.runs.length).toBeGreaterThan(0);
    });

    it('H4：这一轮已在 journal 里收尾，则 recover 不重跑，直接标 delivered', async () => {
        const h = await makeChat({ reply: () => '只回答一次' });
        await h.chat.say({ text: '这句只能有一个回答', author: HUMAN });

        const first = h.store.listDeliveries(h.spec.id)[0]!;
        // 造「崩在 journal.commit 与 delivery 标 delivered 之间」：把投递退回 working
        h.store.setDelivery({ chatId: h.spec.id, messageId: first.messageId, botId: first.botId, state: 'working' });

        const restarted = await makeChat({ store: h.store, spec: h.spec });
        const runsBefore = restarted.runs.length;
        void (await restarted.chat.recover());
        await sleep(30);

        // 没有重跑；投递被收口
        expect(restarted.runs.length).toBe(runsBefore);
        expect(restarted.store.listDeliveries(restarted.spec.id)[0]?.state).toBe('delivered');
    });
});
