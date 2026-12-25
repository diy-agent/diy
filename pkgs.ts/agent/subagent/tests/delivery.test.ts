// delivery.test.ts —— 消息投递模块：消息构造 / 经 adapter 投递 / 消息流水 / 失败包装。

import { describe, expect, it } from 'vitest';

import { SubagentError, type SubagentAdapter, type SubagentMessage } from '@diy-agent/subagent-contracts';
import { createSubagentDelivery } from '@diy-agent/subagent';

interface Delivered {
    message: SubagentMessage;
    first: boolean;
}

function makeAdapter(options?: { fail?: Error }): { adapter: Pick<SubagentAdapter, 'deliver'>; delivered: Delivered[] } {
    const delivered: Delivered[] = [];
    return {
        delivered,
        adapter: {
            deliver: async (input) => {
                if (options?.fail !== undefined) throw options.fail;
                delivered.push(input);
            },
        },
    };
}

const composeInput = {
    fromId: 'p',
    toId: 'c',
    text: '开始干活',
};

describe('createSubagentDelivery', () => {
    it('compose 补齐 id / 时间，并原样透传可选字段（不进流水）', () => {
        let tick = 100;
        const delivery = createSubagentDelivery({
            adapter: makeAdapter().adapter,
            now: () => (tick += 5),
            newMessageId: () => 'm-1',
        });
        const message = delivery.compose({
            fromId: 'p',
            toId: 'c',
            text: 'hi',
            replyTo: 'm-0',
            meta: { tag: 'x' },
        });
        expect(message).toEqual({
            id: 'm-1',
            fromId: 'p',
            toId: 'c',
            text: 'hi',
            replyTo: 'm-0',
            at: 105,
            meta: { tag: 'x' },
        });
        expect(delivery.messages()).toEqual([]);
    });

    it('compose 不给可选字段时结果里没有这些键', () => {
        const delivery = createSubagentDelivery({ adapter: makeAdapter().adapter, now: () => 7 });
        const message = delivery.compose(composeInput);
        expect('replyTo' in message).toBe(false);
        expect('meta' in message).toBe(false);
        expect(message.id).toBe('msg-1');
    });

    it('deliver 把消息与 first 交给 adapter；成功后进流水', async () => {
        const { adapter, delivered } = makeAdapter();
        const delivery = createSubagentDelivery({ adapter, now: () => 1 });
        const message = delivery.compose(composeInput);
        await delivery.deliver(message, { first: true });
        await delivery.deliver(delivery.compose({ ...composeInput, text: '第二条' }));
        expect(delivered).toHaveLength(2);
        expect(delivered[0]).toEqual({ message, first: true });
        expect(delivered[1]?.first).toBe(false);
        expect(delivery.messages().map((m) => m.text)).toEqual(['开始干活', '第二条']);
    });

    it('send = compose + deliver，返回造好的消息', async () => {
        const { adapter, delivered } = makeAdapter();
        const delivery = createSubagentDelivery({ adapter, now: () => 9 });
        const message = await delivery.send({ fromId: 'c', toId: 'p', text: '回报', replyTo: 'msg-1' });
        expect(message.id).toBe('msg-1');
        expect(delivered).toEqual([{ message, first: false }]);
        expect(delivery.messages()).toEqual([message]);
    });

    it('adapter 投递失败 → SubagentError(adapter-failed)，且不进流水', async () => {
        const { adapter } = makeAdapter({ fail: new Error('通道断了') });
        const delivery = createSubagentDelivery({ adapter, now: () => 1 });
        const message = delivery.compose(composeInput);
        const error = await delivery.deliver(message, { first: true }).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SubagentError);
        expect((error as SubagentError).code).toBe('adapter-failed');
        expect((error as SubagentError).message).toContain('通道断了');
        expect(delivery.messages()).toEqual([]);
    });

    it('messages 按 fromId / toId / replyTo 过滤，保持时间正序', async () => {
        const { adapter } = makeAdapter();
        let tick = 0;
        const delivery = createSubagentDelivery({ adapter, now: () => (tick += 1) });
        await delivery.send({ fromId: 'p', toId: 'c', text: '1', replyTo: 'q1' });
        await delivery.send({ fromId: 'c', toId: 'p', text: '2', replyTo: 'q1' });
        await delivery.send({ fromId: 'p', toId: 'c', text: '3' });

        expect(delivery.messages({ fromId: 'p' }).map((m) => m.text)).toEqual(['1', '3']);
        expect(delivery.messages({ toId: 'c' }).map((m) => m.text)).toEqual(['1', '3']);
        expect(delivery.messages({ replyTo: 'q1' }).map((m) => m.text)).toEqual(['1', '2']);
        expect(delivery.messages({ fromId: 'c', toId: 'p' }).map((m) => m.text)).toEqual(['2']);
        expect(delivery.messages().map((m) => m.at)).toEqual([1, 2, 3]);
    });

    it('historyLimit 只留最近的 N 条；<= 0 则一条不记', async () => {
        const { adapter } = makeAdapter();
        const limited = createSubagentDelivery({ adapter, historyLimit: 2, now: () => 1 });
        for (const text of ['a', 'b', 'c']) await limited.send({ fromId: 'p', toId: 'c', text });
        expect(limited.messages().map((m) => m.text)).toEqual(['b', 'c']);

        const none = createSubagentDelivery({ adapter, historyLimit: 0, now: () => 1 });
        await none.send({ fromId: 'p', toId: 'c', text: 'x' });
        expect(none.messages()).toEqual([]);
    });

    it('默认 id 生成器递增且互不相同', async () => {
        const { adapter } = makeAdapter();
        const delivery = createSubagentDelivery({ adapter, now: () => 1 });
        const a = await delivery.send({ fromId: 'p', toId: 'c', text: '1' });
        const b = await delivery.send({ fromId: 'p', toId: 'c', text: '2' });
        expect(a.id).not.toBe(b.id);
        expect(delivery.messages()).toHaveLength(2);
    });
});
