// requestComposition.test.tsx —— 底栏那枚「请求构成」的入口（u21）。
//
// 用户 2026-12-08：「关键是要能分析 agent 消息」。数据早就有（后端 `chat.requests` 读会话日志的
// `request` 记录），但**前端一次都没调过** —— 所以第一件事是「入口在不在、什么时候不该在」。
//
// 判据：
//   P1 后端支持（有 `client.requests`）⇒ 渲染入口，且**打开才拉**（不该每轮都发请求）
//   P2 后端不支持（老服务端 / mock）⇒ **不渲染**，别给人一个点开是空的按钮
//   P3 面板正文里说清「这里只有摘要，全文去哪看」—— 免得人以为界面吞了内容
//
// SSR 到字符串（与 `jobsChip.test.tsx` 同一姿势，仓库里 entity-chat 不开 jsdom）：
// effect 不跑 ⇒ 弹层里的数据永远是「读取中」，正好用来看入口本身。

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';

import type { Room } from '@diy-agent/chat-core';

import { RequestCompositionPanel } from '../src/components/RequestCompositionPanel';
import { diy2 } from '../src/store';

const room = {
    id: 'task:t-1',
    type: 'task',
    data: { title: '测试' },
    members: [],
} as unknown as Room;

/**
 * 临时给 client 挂/摘 `requests`（还原成「老服务端」的形态）。
 *
 * ⚠️ 必须用 `= undefined` 而**不能** `delete`：`requests` 是 `RpcChatClient` 原型上的方法，
 * `delete obj.method` 删不掉自有属性之外的东西 —— 实测删完仍然为真，用例会假绿。
 */
const original = diy2.requests;

afterEach(() => {
    (diy2 as { requests?: typeof original }).requests = original;
});

describe('P1 后端支持 ⇒ 入口在，且默认不拉数据', () => {
    it('渲染一枚按钮，文案是「请求构成」', () => {
        (diy2 as { requests?: unknown }).requests = async () => [];
        const html = renderToStaticMarkup(<RequestCompositionPanel room={room} />);
        expect(html).toContain('<button');
        expect(html).toContain('请求构成');
    });

    it('没打开时不显示「读取中」—— 打开才拉（诊断面板不该每轮都发请求）', () => {
        let calls = 0;
        (diy2 as { requests?: unknown }).requests = async () => {
            calls += 1;
            return [];
        };
        const html = renderToStaticMarkup(<RequestCompositionPanel room={room} />);
        // 弹层没开 ⇒ 内容不渲染、effect 不跑 ⇒ 一次都没调用
        expect(calls).toBe(0);
        expect(html).not.toContain('读取中');
    });
});

describe('P2 后端不支持 ⇒ 不渲染（别给一个点开是空的按钮）', () => {
    it('没有 client.requests 时返回空', () => {
        (diy2 as { requests?: unknown }).requests = undefined;
        const html = renderToStaticMarkup(<RequestCompositionPanel room={room} />);
        expect(html).toBe('');
    });
});

describe('P3 面板里要说清「只有摘要」', () => {
    it('入口 title 指向「这一轮实际发了什么」', () => {
        (diy2 as { requests?: unknown }).requests = async () => [];
        const html = renderToStaticMarkup(<RequestCompositionPanel room={room} />);
        // title 是 hover 的第一手说明：说清它答的是哪个问题
        expect(html).toContain('这一轮实际发了什么');
    });
});
