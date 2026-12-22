// slash-sheet-height.test.ts —— slash 弹层高度可调（u88）的 clamp 规则。
import { describe, expect, it } from 'vitest';

import { clampSlashSheetHeight, SLASH_SHEET_MIN_HEIGHT } from '../src/chat-view/slash-sheet';

describe('clampSlashSheetHeight', () => {
    it('范围 [160, 视口高 - 120]：太小抬到最小、太大留出底部空间', () => {
        expect(clampSlashSheetHeight(300, 800)).toBe(300);
        expect(clampSlashSheetHeight(50, 800)).toBe(SLASH_SHEET_MIN_HEIGHT);
        expect(clampSlashSheetHeight(1000, 800)).toBe(680);
    });

    it('极小视口：下限优先（不会小于 160）', () => {
        expect(clampSlashSheetHeight(300, 200)).toBe(SLASH_SHEET_MIN_HEIGHT);
    });
});
