// pinch-pan —— 触控板 pinch 放大后滚轮平移放大画面的边界与步进（批 19 / u48）。
import { describe, expect, it } from 'vitest';

import { clampPan, panByWheel, type ViewportLike } from '../src/lib/pinch-pan';

/** 1280×720 布局视口、2 倍 pinch（可视区 640×360，offset 450/200） */
const ZOOMED: ViewportLike = { scale: 2, offsetLeft: 450, offsetTop: 200, width: 640, height: 360 };

describe('clampPan', () => {
    it('scale = 1 时归零（清掉平移）', () => {
        expect(clampPan({ scale: 1, offsetLeft: 0, offsetTop: 0, width: 1280, height: 720 }, { x: 100, y: 50 }, 1280, 720)).toEqual({ x: 0, y: 0 });
    });

    it('夹在「放大视口只盖布局视口」的范围里', () => {
        // x ∈ [450 + 640 - 1280, 450] = [-190, 450]；y ∈ [200 + 360 - 720, 200] = [-160, 200]
        expect(clampPan(ZOOMED, { x: -999, y: -999 }, 1280, 720)).toEqual({ x: -190, y: -160 });
        expect(clampPan(ZOOMED, { x: 999, y: 999 }, 1280, 720)).toEqual({ x: 450, y: 200 });
        expect(clampPan(ZOOMED, { x: -100, y: -50 }, 1280, 720)).toEqual({ x: -100, y: -50 });
    });
});

describe('panByWheel', () => {
    it('滚轮增量按屏幕 px 除以 scale 换成布局 CSS px；向下滚=看下面内容（y 变负）', () => {
        expect(panByWheel(ZOOMED, { x: 0, y: 0 }, { x: 100, y: 200 })).toEqual({ x: -50, y: -100 });
        expect(panByWheel(ZOOMED, { x: 0, y: 0 }, { x: -100, y: -200 })).toEqual({ x: 50, y: 100 });
    });

    it('scale = 1 不动', () => {
        expect(panByWheel({ scale: 1, offsetLeft: 0, offsetTop: 0, width: 1280, height: 720 }, { x: 0, y: 0 }, { x: 100, y: 100 })).toEqual({ x: 0, y: 0 });
    });
});
