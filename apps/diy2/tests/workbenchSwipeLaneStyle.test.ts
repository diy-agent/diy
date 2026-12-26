// @vitest-environment happy-dom
// 手势落档后的栏内联样式清理（批 32 回归）：滑动收起/展开后 `.wb-nav-lane` 的内联
// 宽度必须被还原 —— 否则栏宽被冻结在手势那一帧，后续拖宽侧栏会被 overflow:hidden
// 裁掉（右缘把手点不到）且看起来「藏到了右侧页面后面」。
import { describe, expect, it } from 'vitest';

import { applyLaneStyle, restoreLaneStyle, type SavedLaneStyle } from '@diy-agent/workbench-shell';

describe('applyLaneStyle / restoreLaneStyle', () => {
    it('手势期写入的宽高样式在清理时全部还原（整数宽不被 CSSOM 归一化卡住）', () => {
        const el = document.createElement('div');
        const saved: SavedLaneStyle[] = [];
        applyLaneStyle(el, saved, 450, 450);
        expect(el.style.width).toBe('450px');
        applyLaneStyle(el, saved, 28, 450);
        expect(el.style.width).toBe('28px');
        expect(parseFloat(el.style.maxWidth)).toBe(28);
        expect(el.style.flex).toBe('0 0 28px');

        restoreLaneStyle(saved[0]!);

        expect(el.style.width).toBe('');
        expect(el.style.maxWidth).toBe('');
        expect(el.style.flex).toBe('');
        expect(el.style.minWidth).toBe('');
        expect(el.style.getPropertyValue('--wb-lane-full')).toBe('');
    });

    it('小手数宽度（非整数 px）也还原', () => {
        const el = document.createElement('div');
        const saved: SavedLaneStyle[] = [];
        applyLaneStyle(el, saved, 123.5, 420.5);
        restoreLaneStyle(saved[0]!);
        expect(el.style.width).toBe('');
        expect(el.style.maxWidth).toBe('');
        expect(el.style.flex).toBe('');
    });

    it('落档提交后 React 重写的内联样式（如折叠条 flex: 0 0 28px）不被清理抹掉', () => {
        const el = document.createElement('div');
        const saved: SavedLaneStyle[] = [];
        applyLaneStyle(el, saved, 450, 450);
        applyLaneStyle(el, saved, 28, 450);
        // 模拟 flushSync 提交折叠态后 React 写进来的内联样式（finish() 会标 reactStyled）
        el.style.flex = '0 0 28px';
        saved[0]!.reactStyled = true;

        restoreLaneStyle(saved[0]!);

        expect(el.style.flex).toBe('0 0 28px');
        // 其它还是我们写的值 → 照常还原
        expect(el.style.width).toBe('');
        expect(el.style.maxWidth).toBe('');
    });
});
