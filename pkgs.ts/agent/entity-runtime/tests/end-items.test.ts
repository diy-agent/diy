// end-items.test.ts —— 「这一轮是怎么停的」要落到时间线上（`endItems`）。
//
// 为什么钉 interrupted 这条：2026-11-30 用户实测「点了停止，下次进来什么痕迹都没有」。
// 以前的口径是「人自己按的，不用解释」—— 但停完之后：上游请求断没断？已生成的算不算钱？
// 已产出的内容还在不在？这三件事用户只能猜。现在必须写进条目里。

import { describe, expect, it } from 'vitest';

import { endItems } from '@diy-agent/agent';
import type { TurnEndReason } from '@diy-agent/agent';

const ctx = { turn: 7, turnId: 'turn-1', at: 1_700_000_000_000, botId: 'chat:1' };
const reason = (over: Partial<TurnEndReason>): TurnEndReason => ({ type: 'completed', ...over }) as TurnEndReason;

describe('endItems', () => {
    it('人按的停止：落一条 notice（kind=interrupted），说清谁停的 / 停在哪 / 对上游的影响', async () => {
        const items = endItems(reason({ type: 'interrupted', steps: 2 }), ctx);
        expect(items).toHaveLength(1);
        const item = items[0]!;
        expect(item.type).toBe('notice');
        if (item.type !== 'notice') return;
        expect(item.data.kind).toBe('interrupted');
        // 归属：轮级事实，但要知道是哪个 bot 的
        expect(item.data.botId).toBe('chat:1');
        expect(item.author).toBeUndefined();
        // 三件事
        expect(item.data.text).toContain('你按了停止');
        expect(item.data.text).toContain('停在第 2 步');
        expect(item.data.text).toContain('请求已经断开');
        expect(item.data.text).toContain('照常计费');
        expect(item.data.text).toContain('已产出的内容保留');
    });

    it('会话自己的事实一律标 scope=ui（人看得见、模型读不到），并记明是这个 bot 的', async () => {
        // 判据是「谁需要据此改变行为」：失联 / 截断 / 撞步数墙 / 被拦 / 工具没回来
        // 都只是它自己的运行状态 —— 别的 bot 不需要因「你限流了」做任何事。
        for (const over of [
            { type: 'max-tokens' },
            { type: 'max-steps' },
            { type: 'filtered' },
            { type: 'tool-mismatch' },
            { type: 'stalled' },
        ] as const) {
            const item = endItems(reason(over as Partial<TurnEndReason>), ctx)[0];
            expect(item?.scope, String(over.type)).toBe('ui');
            expect(item?.source, String(over.type)).toEqual({ kind: 'bot', botId: 'chat:1' });
            expect(item?.target?.recipients, String(over.type)).toEqual([]);
        }
    });

    it('撞步数上限：文案说清「没干完、需人干预」（不是「先停下」）', async () => {
        const items = endItems(reason({ type: 'max-steps', maxSteps: 200, steps: 200 }), ctx);
        expect(items).toHaveLength(1);
        const item = items[0]!;
        expect(item.type).toBe('notice');
        if (item.type !== 'notice') return;
        expect(item.data.kind).toBe('max-steps');
        expect(item.data.text).toContain('200');
        expect(item.data.text).toContain('没干完');
        expect(item.data.text).toContain('需人干预');
    });

    it('没有步数信息时不硬编「第 0 步」', async () => {
        const items = endItems(reason({ type: 'interrupted' }), ctx);
        expect(items[0]?.type === 'notice' ? items[0].data.text : '').not.toContain('第 0 步');
    });

    it('正常完成不落条目（没话可说）', async () => {
        expect(endItems(reason({ type: 'completed' }), ctx)).toEqual([]);
    });
});
