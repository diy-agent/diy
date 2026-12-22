// slash-sheet.ts —— slash 弹层的常量与纯函数（u88 高度 clamp、命令串、搜索 re-export）。
//
// 为什么单拎出来：composer.tsx 是组件模块，Vite Fast Refresh 要求一个模块**只导出组件**
// （混着导出函数 / 常量会让该模块 invalidate，连带上层 main.tsx 整页 reload ——
// 2026-12-22 用户报「总是不断地刷新屏幕」就是这个）。非组件值放这里。

export const SLASH_SHEET_HEIGHT_KEY = 'diy2:slash-sheet-height';
export const SLASH_SHEET_MIN_HEIGHT = 160;
export const SLASH_SHEET_BOTTOM_GAP = 120;

/** 半屏选择器中线（左列表宽）的记忆（u105）——所有选择器共用一份 */
export const PICKER_SHEET_SPLIT_KEY = 'diy2:picker-sheet-split';
export const PICKER_SPLIT_MIN = 220;
export const PICKER_SPLIT_DEFAULT = 320;
/** 右侧详情至少留这么宽（不要把详情挤成一条缝） */
export const PICKER_SPLIT_DETAIL_MIN = 240;

/** 中线调宽的范围：[220, 视口宽 - 240]（极小视口下限优先） */
export function clampPickerSplitWidth(width: number, viewportWidth: number): number {
    const max = Math.max(PICKER_SPLIT_MIN, viewportWidth - PICKER_SPLIT_DETAIL_MIN);
    return Math.round(Math.min(max, Math.max(PICKER_SPLIT_MIN, width)));
}

/**
 * slash 弹层高度（u88）：默认上半屏（50%），拖底边可调。
 * 最小 160px；向下最多留 120px（别把整个屏幕吃满）。
 */
export function clampSlashSheetHeight(height: number, viewportHeight: number): number {
    const max = Math.max(SLASH_SHEET_MIN_HEIGHT, viewportHeight - SLASH_SHEET_BOTTOM_GAP);
    return Math.round(Math.min(max, Math.max(SLASH_SHEET_MIN_HEIGHT, height)));
}

/** 技能命令（与服务端展开同一串） */
export function skillCommand(name: string): string {
    return `/skill:${name} `;
}

export { searchSkills } from './fuzzy-match';
