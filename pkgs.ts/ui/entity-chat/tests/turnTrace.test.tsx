// turnTrace.test.tsx —— 底栏那枚「执行链」入口的**退场**（u28 → u62）。
//
// 用户 2026-12-09 原话：「正在聊天的对话的实际请求信息，到了 jaeger 里还要查询，
// 很难找到，其实就是**当前监控**」。它当初的验收是「人在对话里，不用离开就能看出这一轮
// 跑到哪、哪一步慢」。
//
// 2026-12-11 用户：「顺便把『执行链』这个按钮删掉」—— 区域 tab「执行」已经是同一份数据的
// 更好形态（表格、可排序、点开有抽屉详情），底栏那枚弹层是重复入口。于是判据反过来：
//   T1 底栏**不再**有「执行链」这一格
//   T2 退出记录：执行视图从区域 tab 进得去（它在 pages.tsx 里注册过）
//   T3 账本合并的语义不变（快照与推送并发，不许互相盖）
//
// SSR 到字符串（entity-chat 不开 jsdom）：
// effect 不跑 ⇒ 弹层里永远是初始态，正好用来看入口本身。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { Chat } from '@diy-agent/chat-core';

import { ComposerBar } from '../src/components/ComposerBar';
import { mergeSpans, SPAN_WINDOW } from '../src/components/TraceLedger';

const chat = ({
	id: 'task:t-1',
	type: 'task',
	title: '测试',
	members: []
}) as unknown as Chat;

describe('T1 「执行链」按钮已经删掉（2026-12-11）', () => {
    it('底栏不再渲染「执行链」', () => {
        const html = renderToStaticMarkup(<ComposerBar chat={chat} />);
        expect(html).not.toContain('执行链');
    });

    it('底栏其它 chip 还在（删一枚入口不是把整行清空）—— 后台任务 chip 已并入标题栏（u67）', () => {
        const html = renderToStaticMarkup(<ComposerBar chat={chat} />);
        // 上下文 / 模型 chip 仍在底栏
        expect(html).toContain('上下文');
        expect(html).toContain('未配置模型');
        // 后台任务入口只剩标题栏那一颗（底栏不再重复画）
        expect(html).not.toContain('后台任务');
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
