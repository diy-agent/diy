// workbench 横向滑动收栏的纯函数（批 32 / u82）：
// 越界橡皮筋（rubber）与 x 行程 → 单栏宽度（widthAt）。
import { describe, expect, it } from 'vitest';

import { rubber, widthAt, type LaneGeom } from '@diy-agent/workbench-shell';

function geom(partial: Partial<LaneGeom>): LaneGeom {
    return {
        id: 'lane',
        selector: '[data-lane]',
        full: 320,
        cw: 0,
        start: 320,
        openAtStart: true,
        shrinkStart: 0,
        shrinkCap: 320,
        growStart: 0,
        growCap: 0,
        ...partial,
    };
}

describe('rubber（越界橡皮筋）', () => {
    it('不越界时为 0；越界增益递减且封顶 140', () => {
        expect(rubber(0)).toBe(0);
        expect(rubber(20)).toBeGreaterThan(0);
        expect(rubber(20)).toBeLessThan(20);
        expect(rubber(9999)).toBeLessThan(140);
        expect(rubber(9999)).toBeGreaterThan(130);
    });
});

describe('widthAt（x 行程换算单栏宽度）', () => {
    // 两栏：导航（256/28）+ 左栏（320/0）。收起方向从左到右逐个收。
    const nav = geom({ id: 'nav', full: 256, cw: 28, start: 256, shrinkStart: 0, shrinkCap: 228 });
    const left = geom({ id: 'left', full: 320, cw: 0, start: 320, shrinkStart: 228, shrinkCap: 320 });

    it('x=0 保持起始宽度', () => {
        expect(widthAt(nav, 0)).toBe(256);
        expect(widthAt(left, 0)).toBe(320);
    });

    it('先收导航，收完才开始收左栏（逐档）', () => {
        expect(widthAt(nav, 114)).toBe(142);
        expect(widthAt(left, 114)).toBe(320); // 还没轮到左栏
        expect(widthAt(nav, 228)).toBe(28);
        expect(widthAt(left, 228)).toBe(320);
        expect(widthAt(left, 228 + 160)).toBe(160);
        expect(widthAt(left, 228 + 320)).toBe(0);
        // 超出行程夹到收起宽度
        expect(widthAt(left, 9999)).toBe(0);
    });

    it('展开方向（x<0）：从右到左按 grow 区间展开', () => {
        const leftCollapsed = geom({
            id: 'left',
            full: 320,
            cw: 0,
            start: 0,
            openAtStart: false,
            shrinkStart: 0,
            shrinkCap: 0,
            growStart: 0,
            growCap: 320,
        });
        expect(widthAt(leftCollapsed, 0)).toBe(0);
        expect(widthAt(leftCollapsed, -160)).toBe(160);
        expect(widthAt(leftCollapsed, -320)).toBe(320);
    });
});
