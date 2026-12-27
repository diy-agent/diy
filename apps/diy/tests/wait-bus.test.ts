// tests/wait-bus.test.ts —— 通用等待核（wait-bus.ts）：变更游标 / 长轮询唤醒 / 过期 / opId 认领。
//
// 只测核本身（不起 app、不碰库）：publish → backlog / watch 的语义边界都在这里钉死。

import { describe, expect, it } from 'vitest';

import { createChangeBus, createOpRegistry } from '../server/wait-bus';

describe('changeBus：cursor 与 backlog', () => {
    it('publish 递增 cursor；backlog 只回 afterCursor 之后的（且按 filter 筛）', () => {
        const bus = createChangeBus();
        expect(bus.cursor).toBe(0);
        bus.publish('chat:a', 'item');
        bus.publish('chat:b', 'item');
        const third = bus.publish('chat:a', 'ledger.changed');
        expect(third.cursor).toBe(3);
        expect(bus.cursor).toBe(3);

        const all = bus.backlog(0);
        expect(all.cursorExpired).toBe(false);
        expect(all.events.map((event) => event.cursor)).toEqual([1, 2, 3]);

        const onlyA = bus.backlog(0, (event) => event.scope === 'chat:a');
        expect(onlyA.events.map((event) => event.kind)).toEqual(['item', 'ledger.changed']);

        const after1 = bus.backlog(1);
        expect(after1.events.map((event) => event.cursor)).toEqual([2, 3]);
    });

    it('cursor 过期：大于当前（重启前 / 乱传）或老于环里最老一条 ⇒ cursorExpired', () => {
        const bus = createChangeBus({ capacity: 2 });
        expect(bus.backlog(5).cursorExpired).toBe(true);
        expect(bus.backlog(-1).cursorExpired).toBe(true);
        bus.publish('chat:a', 'item'); // 1
        bus.publish('chat:a', 'item'); // 2
        bus.publish('chat:a', 'item'); // 3 —— 环里只剩 2、3
        expect(bus.backlog(0).cursorExpired).toBe(true);
        expect(bus.backlog(1).cursorExpired).toBe(false); // 老最老(2)-1 → 还能给 [2,3]
        expect(bus.backlog(1).events.map((event) => event.cursor)).toEqual([2, 3]);
        expect(bus.backlog(2).events.map((event) => event.cursor)).toEqual([3]);
        expect(bus.backlog(3).events).toEqual([]);
        expect(bus.backlog(4).cursorExpired).toBe(true);
    });
});

describe('changeBus：watch 长轮询', () => {
    it('已有匹配事件立即返回，不等满 timeout', async () => {
        const bus = createChangeBus();
        bus.publish('chat:a', 'item');
        const started = Date.now();
        const result = await bus.watch({ afterCursor: 0, timeoutMs: 5_000 });
        expect(result.timedOut).toBe(false);
        expect(result.cursor).toBe(1);
        expect(result.events).toHaveLength(1);
        expect(Date.now() - started).toBeLessThan(500);
    });

    it('无事件时挂起；匹配事件来了立刻醒（不匹配的不醒）', async () => {
        const bus = createChangeBus();
        let done = false;
        const pending = bus.watch({
            afterCursor: 0,
            filter: (event) => event.scope === 'chat:a',
            timeoutMs: 5_000,
        }).then((result) => {
            done = true;
            return result;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(done).toBe(false);
        expect(bus.waiting).toBe(1);

        bus.publish('chat:b', 'item'); // 不匹配：不许醒
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(done).toBe(false);

        bus.publish('chat:a', 'item');
        const result = await pending;
        expect(result.timedOut).toBe(false);
        expect(result.cursor).toBe(2);
        expect(result.events.map((event) => event.scope)).toEqual(['chat:a']);
        expect(bus.waiting).toBe(0);
    });

    it('等到 timeoutMs 没动静 ⇒ timedOut 且不算错（cursor = 当前）', async () => {
        const bus = createChangeBus();
        bus.publish('chat:a', 'item');
        const result = await bus.watch({ afterCursor: 1, timeoutMs: 30 });
        expect(result.timedOut).toBe(true);
        expect(result.events).toEqual([]);
        expect(result.cursor).toBe(1);
        expect(result.cursorExpired).toBe(false);
        expect(bus.waiting).toBe(0);
    });

    it('超时/取消时 cursor 不推进（= afterCursor）—— 被 filter 过滤掉的事件不算进度', async () => {
        const bus = createChangeBus();
        bus.publish('chat:a', 'item'); // cursor 1
        const pending = bus.watch({
            afterCursor: 1,
            filter: (event) => event.scope === 'chat:b',
            timeoutMs: 30,
        });
        bus.publish('chat:a', 'item'); // cursor 2：不匹配 → 不醒、也不算进度
        const result = await pending;
        expect(result.timedOut).toBe(true);
        expect(result.cursor).toBe(1);
        // 换个 filter 用同一个 cursor 还能拿到那条事件（不丢）
        const later = await bus.watch({
            afterCursor: 1,
            filter: (event) => event.scope === 'chat:a',
            timeoutMs: 20,
        });
        expect(later.timedOut).toBe(false);
        expect(later.events.map((event) => event.cursor)).toEqual([2]);
    });

    it('AbortSignal 取消 ⇒ 立刻收尾（定时器不残留、waiting 归零）', async () => {
        const bus = createChangeBus();
        const controller = new AbortController();
        const pending = bus.watch({ afterCursor: 0, timeoutMs: 10_000, signal: controller.signal });
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(bus.waiting).toBe(1);
        controller.abort();
        const result = await pending;
        expect(result.timedOut).toBe(true);
        expect(bus.waiting).toBe(0);
    });

    it('并发等待超过上限 ⇒ 抛错（不静默堆长轮询）', async () => {
        const bus = createChangeBus({ maxWaiters: 2 });
        const a = bus.watch({ afterCursor: 0, timeoutMs: 5_000 });
        const b = bus.watch({ afterCursor: 0, timeoutMs: 5_000 });
        await expect(bus.watch({ afterCursor: 0, timeoutMs: 5_000 })).rejects.toThrow(/等待并发已满/);
        bus.reset();
        await Promise.all([a, b]);
        expect(bus.waiting).toBe(0);
    });

    it('reset：唤醒所有等待方，cursor 归零（旧 cursor 一律过期）', async () => {
        const bus = createChangeBus();
        bus.publish('chat:a', 'item');
        const pending = bus.watch({ afterCursor: 1, timeoutMs: 10_000 });
        await new Promise((resolve) => setTimeout(resolve, 10));
        bus.reset();
        const result = await pending;
        expect(result.timedOut).toBe(true);
        expect(bus.cursor).toBe(0);
        expect(bus.backlog(1).cursorExpired).toBe(true);
    });
});

describe('opRegistry：opId 完成认领', () => {
    it('start → pending；settle → 终态带 result / error', () => {
        const ops = createOpRegistry();
        ops.start({ opId: 'compact:1', kind: 'chat.compact', scope: 'chat:a' });
        expect(ops.get('compact:1')?.state).toBe('pending');

        expect(ops.settle('compact:1', { state: 'done', result: { dropped: 3 } })).toBe(true);
        const record = ops.get('compact:1');
        expect(record?.state).toBe('done');
        expect(record?.result).toEqual({ dropped: 3 });
        expect(record?.endedAt).toEqual(expect.any(Number));
        // 未知 opId 不命中
        expect(ops.settle('compact:404', { state: 'done' })).toBe(false);
    });

    it('settleFirst：同 kind + scope 里认领最早一条 pending', () => {
        const ops = createOpRegistry();
        ops.start({ opId: 'compact:a', kind: 'chat.compact', scope: 'chat:a' });
        ops.start({ opId: 'compact:b', kind: 'chat.compact', scope: 'chat:a' });
        ops.start({ opId: 'compact:other', kind: 'chat.compact', scope: 'chat:b' });

        const hit = ops.settleFirst({
            kind: 'chat.compact',
            scope: 'chat:a',
            outcome: { state: 'done', result: { dropped: 1 } },
        });
        expect(hit?.opId).toBe('compact:a');
        expect(ops.get('compact:a')?.state).toBe('done');
        expect(ops.get('compact:b')?.state).toBe('pending');
        expect(ops.get('compact:other')?.state).toBe('pending');
    });

    it('终态超过 TTL 被清理（pending 不动）；超过上限先丢老的终态', () => {
        let clock = 1_000;
        const ops = createOpRegistry({ ttlMs: 100, limit: 3, now: () => clock });
        ops.start({ opId: 'a', kind: 'k', scope: 's' });
        ops.settle('a', { state: 'done' });
        ops.start({ opId: 'b', kind: 'k', scope: 's' }); // pending：TTL 也不动
        clock += 200;
        ops.start({ opId: 'c', kind: 'k', scope: 's' }); // 这次 start 会先 prune
        expect(ops.get('a')).toBeUndefined();
        expect(ops.get('b')?.state).toBe('pending');

        ops.settle('c', { state: 'failed', error: 'boom' });
        ops.start({ opId: 'd', kind: 'k', scope: 's' });
        ops.start({ opId: 'e', kind: 'k', scope: 's' });
        // 上限 3：老的终态（c）先被丢，pending（b/d/e）不动
        expect(ops.list().length).toBeLessThanOrEqual(3);
        expect(ops.get('c')).toBeUndefined();
        expect(ops.get('b')?.state).toBe('pending');
    });
});
