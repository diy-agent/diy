// turnFooterFailure.test.tsx —— 失败不能只有一行红字：失联 / 报错要在轮次底部补一张卡。
//
// 2026-11-30 用户原话：「本轮失联 · 5m23s · 7 次工具 这个没有给出错误卡，可以加上统一的错误卡，
// 既然可以重试，就提供按钮」。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { TurnFooter } from '../src/components/TurnFooter';
import type { TimelineEntry } from '@diy-agent/chat-core';

function entryWithReason(reason: NonNullable<NonNullable<TimelineEntry['turn']>['reason']>): TimelineEntry {
    return {
        key: 'a1',
        kind: 'assistant',
        turnId: 't1',
        parts: [{ kind: 'text', text: '说到一半' }],
        streaming: false,
        deliveries: [],
        at: 0,
        turn: { startedAt: 0, endedAt: 1000, reason },
    };
}

const STALLED = { type: 'stalled', awaiting: 'model-stream', idleMs: 323_000 } as const;

describe('TurnFooter 的失败卡', () => {
    it('失联：卡上有说明 + 重试（不只是一行「本轮失联」）', () => {
        const html = renderToStaticMarkup(
            <TurnFooter entry={entryWithReason(STALLED)} roomId="r1" retryText="继续做" />,
        );
        expect(html).toContain('没进展');
        expect(html).toContain('重试');
    });

    it('正文里已经有错误条目时不再补一张（同一件事说两遍）', () => {
        const html = renderToStaticMarkup(
            <TurnFooter entry={entryWithReason(STALLED)} roomId="r1" retryText="继续做" failureCard={false} />,
        );
        expect(html).toContain('本轮失联');
        // 页脚的 title 里还有那句 detail，所以判据看「有没有第二张卡」：alert 的数量
        expect(html).not.toContain('role="alert"');
    });

    it('正常收尾（completed）不出卡', () => {
        const html = renderToStaticMarkup(
            <TurnFooter entry={entryWithReason({ type: 'completed' })} roomId="r1" retryText="继续做" />,
        );
        expect(html).not.toContain('重试');
    });
});
