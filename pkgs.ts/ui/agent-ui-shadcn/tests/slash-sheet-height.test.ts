// slash-sheet-height.test.ts —— slash 弹层高度可调（u88）的 clamp 规则。
import { describe, expect, it } from 'vitest';

import {
    clampPickerSplitWidth,
    clampSlashSheetHeight,
    PICKER_SPLIT_MIN,
    SLASH_SHEET_MIN_HEIGHT,
} from '../src/chat-view/slash-sheet';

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

describe('clampPickerSplitWidth（u105 半屏中线可调）', () => {
    it('范围 [220, 视口宽 - 240]：太窄抬到最小，太宽给右侧详情留 240', () => {
        expect(clampPickerSplitWidth(360, 1200)).toBe(360);
        expect(clampPickerSplitWidth(50, 1200)).toBe(PICKER_SPLIT_MIN);
        expect(clampPickerSplitWidth(1000, 1200)).toBe(960);
    });

    it('极小视口：下限优先', () => {
        expect(clampPickerSplitWidth(300, 300)).toBe(PICKER_SPLIT_MIN);
    });
});
