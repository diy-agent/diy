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
