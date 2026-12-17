// stepNextHandoff.test.ts —— `step_next` 交接在时间线上的两处表达（2026-12-17）。
//
//   1. 位置：step-next notice 是**上一轮**里造的、却记在下一轮的 turn 上 ——
//      展示要挪到上一轮所有条目之后（同一步里它常早于别的工具 / notice 创建）；
//   2. 轮尾：上一轮的结算行改口「已交接下一轮」（不是「完成」）；
//   3. 备注：notice 的 `note` 拼在 instruction 之后的正文里给界面上。

import { describe, expect, it } from 'vitest';

import { turnSettleOf } from '../src/end-footer';
import { buildTimeline } from '../src/timeline';
import type { Bot, Item } from '../src/types';

const OWNER: Bot = { id: 'bot:owner', name: 'diy', color: '#111', persona: '', homeChatId: 'proj:x', modelKey: 'm' };
const BOTS = { [OWNER.id]: OWNER };
const HUMAN = { id: 'human:me', name: '我', color: '#999', role: 'human' as const };
const owner = { id: OWNER.id, name: OWNER.name, color: OWNER.color, role: 'bot' as const };

function item(seq: number, patch: Partial<Item> & Pick<Item, 'type' | 'turn' | 'turnId' | 'data'>): Item {
    return {
        id: `i${seq}`,
        seq,
        order: seq,
        at: 1_700_000_000_000 + seq,
        status: 'done',
        ...patch,
    } as Item;
}

describe('step_next 交接的时间线表达', () => {
    const items: Item[] = [
        item(1, { type: 'chat', turn: 1, turnId: 't1', author: HUMAN, data: { text: '开始' } }),
        item(2, { type: 'chat', turn: 1, turnId: 't1', author: owner, data: { text: '第一轮完成' } }),
        // notice 先创建（order 3）却记在下一轮 t2 上 —— 同一轮之后还有一条普通 notice（order 4）
        item(3, {
            type: 'notice',
            turn: 2,
            turnId: 't2',
            source: { kind: 'system', id: 'step-next', label: '已安排下一轮' },
            data: {
                text: 'R2 复审刚才的改动',
                kind: 'step-next',
                botId: OWNER.id,
                note: '本轮没按计划建 worktree',
                display: '**步骤 2/5 · 复审 → 打回 1 开发**',
            },
        }),
        item(4, {
            type: 'notice',
            turn: 1,
            turnId: 't1',
            source: { kind: 'system', id: 'session' },
            data: { text: '这一轮结束', kind: 'max-steps' },
        }),
        item(5, { type: 'chat', turn: 2, turnId: 't2', author: owner, data: { text: '第二轮完成' } }),
    ];
    const turns = {
        [`t1\u0000${OWNER.id}`]: { startedAt: 1, endedAt: 2, reason: { type: 'completed' as const } },
        [`t2\u0000${OWNER.id}`]: { startedAt: 3, endedAt: 4, reason: { type: 'completed' as const } },
    };

    const entries = buildTimeline(items, [], BOTS, { turns });
    const noticeEntry = entries.find((entry) => entry.kind === 'notice' && entry.turnId === 't2');

    it('notice 排在上一轮的其它条目之后（不按创建时刻夹在中间）', () => {
        const kinds = entries.map((entry) => `${entry.kind}:${entry.turnId}`);
        // 上一轮的普通 notice（i4）排在 step-next notice 之前
        const first = entries.findIndex((entry) => entry.key === 'i4');
        const second = entries.findIndex((entry) => entry.key === 'i3');
        expect(first).toBeGreaterThanOrEqual(0);
        expect(second).toBeGreaterThan(first);
        expect(kinds.length).toBe(entries.length);
    });

    it('上一轮的结算行改口「已交接下一轮」；下一轮仍是「完成」', () => {
        const first = entries.find((entry) => entry.turnId === 't1' && entry.kind === 'assistant');
        const second = entries.find((entry) => entry.turnId === 't2' && entry.kind === 'assistant');
        expect(first?.turn?.handedOff).toBe(true);
        expect(turnSettleOf(first?.turn)?.label).toBe('已交接下一轮');
        expect(second?.turn?.handedOff).toBeUndefined();
        expect(turnSettleOf(second?.turn)?.label).toBe('完成');
    });

    it('notice 带 itemIds（界面「源代码」凭它回查原始 Item，而不是显示派生视图）', () => {
        expect(noticeEntry?.itemIds).toEqual(['i3']);
    });

    it('正文优先用 display（给人看的图示），note 拼在后面；指令文本不混进展示', () => {
        const text = noticeEntry?.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        expect(text).toContain('**步骤 2/5 · 复审 → 打回 1 开发**');
        expect(text).toContain('备注：本轮没按计划建 worktree');
        expect(text).not.toContain('R2 复审刚才的改动');
    });

    it('没给 display 时回落显示指令文本（老数据 / 一般 notice）', () => {
        const fallbackItems: Item[] = [
            item(1, { type: 'chat', turn: 1, turnId: 't1', author: HUMAN, data: { text: '开始' } }),
            item(2, {
                type: 'notice',
                turn: 2,
                turnId: 't2',
                source: { kind: 'system', id: 'step-next', label: '已安排下一轮' },
                data: { text: '回到第 1 步开发', kind: 'step-next', botId: OWNER.id },
            }),
        ];
        const entries2 = buildTimeline(fallbackItems, [], BOTS);
        const notice2 = entries2.find((entry) => entry.kind === 'notice' && entry.turnId === 't2');
        const text = notice2?.parts.map((part) => (part.kind === 'text' ? part.text : '')).join('');
        expect(text).toBe('回到第 1 步开发');
    });
});
