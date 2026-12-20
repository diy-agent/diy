// log.test.ts —— AG-UI 事件账本（per-thread seq / 重放 / 有界 LRU）。
import { describe, expect, it } from 'vitest';

import { aguiSeqOf, createAguiEventLog, type AguiEvent } from '../src/index';

const ev = (type: string): AguiEvent => ({ type, timestamp: 1 }) as unknown as AguiEvent;

describe('createAguiEventLog', () => {
    it('按线程递增 seq 挂在 metadata.diy.seq（合并不丢已有 diy 字段、不改原对象）；since 从 fromSeq 之后取', () => {
        const log = createAguiEventLog();
        const a = log.append('t1', ev('RUN_STARTED'));
        const src = { type: 'RUN_FINISHED', timestamp: 2, metadata: { diy: { reason: 'done' } } } as unknown as AguiEvent;
        const b = log.append('t1', src);
        expect(aguiSeqOf(a)).toBe(1);
        expect(aguiSeqOf(b)).toBe(2);
        expect((b as { metadata?: { diy?: Record<string, unknown> } }).metadata?.diy).toEqual({ reason: 'done', seq: 2 });
        expect((src as { metadata?: { diy?: Record<string, unknown> } }).metadata?.diy).toEqual({ reason: 'done' }); // 原对象没被改
        expect(log.lastSeq('t1')).toBe(2);
        expect(log.since('t1', 1).map(aguiSeqOf)).toEqual([2]);
        expect(log.since('t1').map(aguiSeqOf)).toEqual([1, 2]);
        expect(log.since('t1', 2)).toEqual([]);
        expect(log.lastSeq('nope')).toBe(0);
        // 另一条线程自己从 1 起
        log.append('t2', ev('RUN_STARTED'));
        expect(log.lastSeq('t2')).toBe(1);
    });

    it('有界：每条线程最多留 maxEventsPerThread（先进先出）；线程数最多 maxThreads（LRU）', () => {
        const log = createAguiEventLog({ maxEventsPerThread: 2, maxThreads: 1 });
        for (let i = 0; i < 3; i += 1) log.append('t1', ev('CUSTOM'));
        expect(log.lastSeq('t1')).toBe(3);
        expect(log.since('t1').map(aguiSeqOf)).toEqual([2, 3]); // 最旧的 1 被淘汰
        log.append('t2', ev('RUN_STARTED'));
        expect(log.lastSeq('t1')).toBe(0); // LRU 淘汰了 t1 的账本
        expect(log.lastSeq('t2')).toBe(1);
        log.clear('t2');
        expect(log.lastSeq('t2')).toBe(0);
    });
});
