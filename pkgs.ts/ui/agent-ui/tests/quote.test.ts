// quote.test.ts —— 选中页面文字 → 引用给助手 的纯函数口径。

import { describe, expect, it } from 'vitest';

import { formatQuotedMessage, normalizeQuoteText, QUOTE_MAX_CHARS } from '@diy-agent/agent-ui';

describe('normalizeQuoteText（选区 → 引用正文）', () => {
    it('去首尾空白、统一换行、压多余空行', () => {
        expect(normalizeQuoteText('  第一行\r\n第二行  \n\n\n\n第二段  ')).toBe('第一行\n第二行\n\n第二段');
    });

    it('空 / 单字 = undefined（误选不算引用）', () => {
        expect(normalizeQuoteText('   ')).toBeUndefined();
        expect(normalizeQuoteText('好')).toBeUndefined();
    });

    it('超长截断到 QUOTE_MAX_CHARS 并带省略号', () => {
        const long = '字'.repeat(QUOTE_MAX_CHARS + 50);
        const out = normalizeQuoteText(long);
        expect(out).toBeDefined();
        expect(out?.length).toBe(QUOTE_MAX_CHARS);
        expect(out?.endsWith('…')).toBe(true);
    });
});

describe('formatQuotedMessage（引用 + 问题 → 消息正文）', () => {
    it('markdown 引用块 + 空行 + 问题；多行逐行加 >', () => {
        expect(formatQuotedMessage('库版本 132 / 134\n本次 2 项待迁移', '现在什么状态？')).toBe(
            '> 库版本 132 / 134\n> 本次 2 项待迁移\n\n现在什么状态？',
        );
    });

    it('空行写成裸 >；空问题兜底一句说明', () => {
        expect(formatQuotedMessage('A\n\nB', '  ')).toBe('> A\n>\n> B\n\n（引用了页面上的这段内容）');
    });
});
