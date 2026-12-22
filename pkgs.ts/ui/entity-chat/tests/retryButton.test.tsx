// RetryButton —— 2026-12-22 用户：重试按钮用设计 token 一级主行动档（实心 primary）。

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { RetryButton } from '../src/components/RetryButton';

describe('RetryButton', () => {
    it('用一级主行动档（实心 primary，不是 outline）', () => {
        const html = renderToStaticMarkup(<RetryButton chatId="r1" text="继续做" />);
        expect(html).toContain('bg-primary');
        expect(html).toContain('重试');
    });
});
