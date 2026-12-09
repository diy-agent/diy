// turnTrace.test.tsx —— 底栏那枚「执行链」的入口（u28）。
//
// 用户 2026-12-09 原话：「正在聊天的对话的实际请求信息，到了 jaeger 里还要查询，
// 很难找到，其实就是**当前监控**」。所以这个面板的验收不是「好看」，
// 而是「人在对话里，不用离开就能看出这一轮跑到哪、哪一步慢」。
//
// 判据：
//   T1 入口存在且说明它不给 Jaeger 添麻烦（人得知道这数据从哪来）
//   T2 没数据时说的是「还没有 span」而不是空白（别让人以为坏了）
//   T3 与「请求构成」共存 —— 两个面板说的是同一轮的两个面，不能互相顶掉
//
// SSR 到字符串（与 `requestComposition.test.tsx` 同一姿势：entity-chat 不开 jsdom）：
// effect 不跑 ⇒ 弹层里永远是初始态，正好用来看入口本身。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { Room } from '@diy-agent/chat-core';

import { ComposerBar } from '../src/components/ComposerBar';
import { mergeSpans, SPAN_WINDOW } from '../src/components/TraceLedger';

const room = {
    id: 'task:t-1',
    type: 'task',
    data: { title: '测试' },
    members: [],
} as unknown as Room;

describe('T1 入口在不在', () => {
    it('底栏渲染「执行链」', () => {
        const html = renderToStaticMarkup(<ComposerBar room={room} />);
        expect(html).toContain('执行链');
    });

    it('title 里说清「不用跳 Jaeger」—— 这正是它存在的理由', () => {
        const html = renderToStaticMarkup(<ComposerBar room={room} />);
        expect(html).toContain('不跳 Jaeger');
    });
});

describe('T3 与「请求构成」共存', () => {
    it('两个入口都在（一个说内容、一个说过程，不该互相顶掉）', () => {
        const html = renderToStaticMarkup(<ComposerBar room={room} />);
        expect(html).toContain('执行链');
        expect(html).toContain('请求构成');
    });
});

describe('账本合并：快照与推送是并发的，不许互相盖（u32）', () => {
    it('mergeSpans 按 seq 去重、保全部、按时间升序', () => {
        // 真事场景：进「执行」视图时拉一次快照（带网络往返），而推送已经在流了。
        // 第一版是 `setSpans(快照)` —— 快照晚到会把已推来的那几条盖掉，界面上「一闪就没了」。
        const span = (seq: number) => ({
            name: 'diy2.turn',
            trace_id: 'a'.repeat(32),
            span_id: `s${String(seq)}`,
            at: '2026-12-09T20:00:00.000+0800',
            seq,
        });
        // 推送先到 5、6；快照含 1..5（进来之前跑过的）
        const pushed = [span(5), span(6)];
        const snapshot = [span(1), span(2), span(3), span(4), span(5)];
        const merged = mergeSpans(pushed, snapshot);
        expect(merged.map((s) => s.seq)).toEqual([1, 2, 3, 4, 5, 6]);
        // 同一条不会出现两次（快照与推送必然重叠）
        expect(new Set(merged.map((s) => s.seq)).size).toBe(merged.length);
    });

    it('超过窗口就丢最旧的', () => {
        const span = (seq: number) => ({
            name: 'diy2.turn',
            trace_id: 'a'.repeat(32),
            span_id: `s${String(seq)}`,
            at: '2026-12-09T20:00:00.000+0800',
            seq,
        });
        const many = Array.from({ length: SPAN_WINDOW + 20 }, (_, index) => span(index + 1));
        const merged = mergeSpans(many, undefined);
        expect(merged).toHaveLength(SPAN_WINDOW);
        expect(merged[0]!.seq).toBe(21);
    });
});
