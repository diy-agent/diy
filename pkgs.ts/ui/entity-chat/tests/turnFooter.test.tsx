// turnFooter.test.tsx —— 轮次**结算行**（这一轮干完了，结果怎么算）。
//
// 2026-12-09 分工改过一次：运行中的状态行搬到 `LiveStatusLine`（宿主固定在列表末尾，
// 见那里的测试），这一行只在结束后出现。这里钉住：
//   1. 结束时是结算：`<完成图标>·耗时·tokens·金额·YYYY-MM-DD HH:MM`（2026-12-21 紧凑化；
//      步数 / 工具次数只在悬停 title）；
//   2. 异常收尾说清是什么停的；
//   3. **还在跑时这一行不出现**（不然同一轮就有两份状态）；
//   4. 既没在跑也没有结算事实时也不占位置（老数据 / 快照重放）。

import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TimelineEntry } from '@diy-agent/chat-core';

import { TurnFooter } from '../src/components/TurnFooter';

const bot = { id: 'b1', name: 'diy', color: '#111', role: 'bot' as const };

function entry(overrides: Partial<TimelineEntry>): TimelineEntry {
    return {
        key: 't1:b1',
        kind: 'assistant',
        turnId: 't1',
        author: bot,
        parts: [],
        streaming: false,
        deliveries: [],
        at: 1_000,
        ...overrides,
    } as TimelineEntry;
}

describe('TurnFooter', () => {
    it('还在跑：这一行不出现（状态在末尾那条 LiveStatusLine 上，只有一处）', () => {
        const startedAt = Date.now() - 12_000;
        expect(
            renderToStaticMarkup(<TurnFooter entry={entry({ streaming: true, turn: { startedAt } })} chatId="r1" />),
        ).toBe('');
        expect(
            renderToStaticMarkup(
                <TurnFooter entry={entry({ waiting: true, turn: { startedAt } })} chatId="r1" />,
            ),
        ).toBe('');
    });

    it('结束：结算片段 + 结束时刻，标签用页脚那套文案', () => {
        // 用**今天**的 22:28 起算：结束时刻写完整年月日+时间（2026-12-21 用户裁）
        const startedAt = new Date();
        startedAt.setHours(22, 28, 0, 0);
        const endedAt = startedAt.getTime() + 192_000;
        const pad = (n: number): string => String(n).padStart(2, '0');
        const absTime = `${startedAt.getFullYear()}-${pad(startedAt.getMonth() + 1)}-${pad(startedAt.getDate())} 22:31`;
        const html = renderToStaticMarkup(
            <TurnFooter
                entry={entry({
                    turn: {
                        startedAt,
                        endedAt,
                        usage: { inputTokens: 12_000, outputTokens: 400 },
                        toolCalls: 2,
                        reason: { type: 'completed', steps: 7 },
                    },
                })}
                chatId="r1"
            />,
        );
        // 完成状态图标带 aria-label「完成」（不再占可见文字）
        expect(html).toContain('aria-label="完成"');
        // 可见行紧凑：`·3m12s·12.4k·<年月日 时:分>`（无 `tokens` 后缀、无空格）
        expect(html).toContain(`·3m12s·12.4k·${absTime}`);
        expect(html).not.toContain('结束于 22:31');
        // 步数 / 工具次数只在悬停 title
        expect(html).toContain('7 步');
        expect(html).toContain('2 次工具');
        expect(html).not.toContain('已用');
    });

    it('异常收尾说清是什么停的（不许只写「完成」）', () => {
        const html = renderToStaticMarkup(
            <TurnFooter
                entry={entry({ turn: { startedAt: 0, endedAt: 1_000, reason: { type: 'max-tokens' } } })}
                chatId="r1"
            />,
        );
        expect(html).toContain('被输出上限截断');
    });

    it('既没在跑且没有结算事实：这一行不占位置', () => {
        expect(renderToStaticMarkup(<TurnFooter entry={entry({})} chatId="r1" />)).toBe('');
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('跨过零点还开着的页面：结束时刻仍写完整年月日+时间（基准是 endedAt 自己，不是「现在」）', () => {
        // 旧实现拿 `useNow(false)` 的值当基准 —— 它停在挂载那一刻，跨天后判「不是今天」
        // 于是把「22:31」写成「11-24 22:31」。现在一律写完整年月日+时间，不依赖 now。
        const endedAt = new Date(2026, 10, 24, 22, 31, 0).getTime();
        vi.useFakeTimers();
        vi.setSystemTime(new Date(2026, 10, 25, 9, 0, 0));
        const html = renderToStaticMarkup(
            <TurnFooter
                entry={entry({
                    turn: { startedAt: endedAt - 192_000, endedAt, reason: { type: 'completed', steps: 1 } },
                })}
                chatId="r1"
            />,
        );
        expect(html).toContain('·3m12s·2026-11-24 22:31');
        expect(html).not.toContain('结束于 11-24');
    });
});
