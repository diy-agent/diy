// typing.test.ts —— 「正在跑」那条末尾条目（运行中状态行的宿主）什么时候出现、落在哪。
//
// 2026-12-09 改过契约（用户报「状态栏跳上跳下」）：以前它只在「还没产出任何内容」时出现，
// 一有内容就消失、状态行改挂到那条回复上 —— 宿主一换，整行就上下挪一次。
// 现在：**只要这个 bot 在跑，末尾就有一条**（位置无锚点 ⇒ 永远在列表最末），
// 「还在跑」的标记（`waiting`）仍照旧打在它自己那条回复上（RunsView / JobCard 靠它）。

import { describe, expect, it } from 'vitest';
import { buildTimeline } from '../src/timeline';

const bot = { id: 'b1', name: 'diy', color: '#111', persona: '', homeChatId: 'r', modelKey: 'm' };
const author = { id: 'b1', name: 'diy', color: '#111', role: 'bot' as const };

describe('typing', () => {
    it('speaking bot 没有任何条目：补一条占位（位置在末尾）', () => {
        const entries = buildTimeline([], [], { b1: bot }, { speaking: ['b1'] });
        expect(entries.map((e) => e.kind)).toEqual(['typing']);
    });

    it('已经在流式输出：正文之外**仍然**有这条末尾状态行（宿主固定，不再随内容换位置）', () => {
        const item = {
            id: 'i1',
            seq: 1,
            turnId: 't',
            at: 0,
            status: 'streaming' as const,
            author,
            type: 'chat' as const,
            data: { text: 'hi' },
        };
        const entries = buildTimeline([item], [], { b1: bot }, { speaking: ['b1'] });
        expect(entries.map((e) => e.kind)).toEqual(['assistant', 'typing']);
        // 状态行的宿主永远是最后一条
        expect(entries.at(-1)?.kind).toBe('typing');
    });

    it('本轮已有内容但没在流式（工具跑完等下一段）：回复标 waiting，状态行仍在末尾', () => {
        const tool = {
            id: 'tool-1',
            seq: 1,
            turnId: 't',
            at: 1000,
            status: 'done' as const,
            author,
            type: 'tool' as const,
            data: { name: 'bash', args: { command: 'ls' }, state: 'ok' as const },
        };
        const entries = buildTimeline([tool], [], { b1: bot }, { speaking: ['b1'] });
        expect(entries.map((e) => e.kind)).toEqual(['assistant', 'typing']);
        // RunsView / JobCard 的「这一轮还挂着」靠它
        expect(entries[0]?.waiting).toBe(true);
        expect(entries[0]?.at).toBe(1000);
        // 「已用」的起点用本轮开始时刻（服务端给的 startedAt 优先，这里退到条目时刻）
        expect(entries.at(-1)?.at).toBe(1000);
    });

    it('一轮跑着而账本卡片晚到：状态行仍在本轮最后（不会跑到卡片上面去）', () => {
        // 用户报的原现场：账本 notice 在状态行上面 → 一会儿又到下面
        const human = {
            id: 'h1',
            seq: 1,
            order: 1,
            turnId: 't',
            at: 100,
            status: 'done' as const,
            author: { id: 'human:me', name: '我', color: '#999', role: 'human' as const },
            type: 'chat' as const,
            data: { text: '干活' },
        };
        const ledger = {
            id: 'n1',
            seq: 2,
            order: 2,
            turnId: 't',
            at: 200,
            status: 'done' as const,
            type: 'notice' as const,
            data: { text: '账本新增：1 条', kind: 'requirements' },
        };
        const entries = buildTimeline([human, ledger], [], { b1: bot }, { speaking: ['b1'] });
        expect(entries.map((e) => e.kind)).toEqual(['user', 'notice', 'typing']);
    });
});
