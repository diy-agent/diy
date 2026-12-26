// tests/placement.test.ts —— 副屏落位纯函数层（不 import electron / 不依赖当前平台）：
// 选屏只用系统事实（显式 id / 非内建 / 非主屏），绝不看 label 文字；几何沿用既有 sidecar 口径。

import { describe, expect, it } from 'vitest';

import {
    pickSecondaryDisplay,
    placementEnabledFromEnv,
    placementRectOf,
    secondaryDisplayRect,
    type DisplayLike,
} from '../src/placement';

const builtin: DisplayLike & { label: string } = {
    id: 1,
    internal: true,
    label: 'Built-in Retina Display',
    bounds: { x: 0, y: 0, width: 1440, height: 900 },
};
const sidecar: DisplayLike & { label: string } = {
    id: 2,
    internal: false,
    label: 'Sidecar Display',
    bounds: { x: 1440, y: 43, width: 1024, height: 768 },
};
const external: DisplayLike & { label: string } = {
    id: 3,
    internal: false,
    label: 'DELL U2720Q',
    bounds: { x: -1920, y: 0, width: 1920, height: 1080 },
};
const externalLikeBuiltin: DisplayLike & { label: string } = {
    id: 4,
    internal: true,
    label: 'DELL 外接屏（label 说外接但系统属性是内建）',
    bounds: { x: 0, y: 900, width: 1920, height: 1080 },
};

describe('pickSecondaryDisplay（不按 label 猜屏）', () => {
    it('显式 displayId：命中就用（可在任意屏，含主屏）', () => {
        expect(pickSecondaryDisplay([builtin, sidecar, external], 1, { displayId: 3 })?.id).toBe(3);
        expect(pickSecondaryDisplay([builtin, sidecar], 1, { displayId: 1 })?.id).toBe(1);
    });

    it('显式 displayId 不存在 → null（拔了不乱猜别的屏）', () => {
        expect(pickSecondaryDisplay([builtin, sidecar], 1, { displayId: 99 })).toBeNull();
    });

    it('未指定：非主屏里优先 internal=false 的系统属性', () => {
        expect(pickSecondaryDisplay([builtin, external, sidecar], 1)?.id).toBe(3);
    });

    it('label 文字不参与判定：叫 Sidecar 但 internal=true 的屏不会被优先选中', () => {
        // 4 号 label 带「外接屏」但 internal=true；2 号 internal=false → 选 2
        expect(pickSecondaryDisplay([builtin, externalLikeBuiltin, sidecar], 1)?.id).toBe(2);
        // 只有内建屏（即使 label 写了 seahorse/sidecar/ipad）→ 退回第一个非主屏，不靠名字猜随航
        const fakeSidecar: DisplayLike & { label: string } = {
            id: 5,
            internal: true,
            label: '随航/ipad/sidecar 名字骗人',
            bounds: { x: 0, y: 0, width: 100, height: 100 },
        };
        expect(pickSecondaryDisplay([builtin, fakeSidecar], 1)?.id).toBe(5);
    });

    it('单屏 → null（退回默认窗口位置）', () => {
        expect(pickSecondaryDisplay([builtin], 1)).toBeNull();
    });
});

describe('placementRectOf（几何：宽占满 / 高内缩 48 居中 / 左上原点）', () => {
    it('现有 sidecar 几何口径：1024x768 @ (1440, 43) → 1024x720 @ (1440, 67)', () => {
        expect(placementRectOf(sidecar)).toEqual({ x: 1440, y: 67, width: 1024, height: 720 });
    });

    it('高度不够时钳到最小高度（不出现负高）', () => {
        const tiny: DisplayLike = { id: 9, bounds: { x: 0, y: 0, width: 800, height: 200 } };
        const rect = placementRectOf(tiny);
        expect(rect.height).toBe(320);
        expect(rect.y).toBe(0);
    });

    it('可调内缩 / 最小高度 / 取整', () => {
        const odd: DisplayLike = { id: 9, bounds: { x: 10.4, y: 20.6, width: 1000.4, height: 799.5 } };
        expect(placementRectOf(odd, { heightInset: 100, minHeight: 100 })).toEqual({
            x: 10,
            y: 70,
            width: 1000,
            height: 700,
        });
    });
});

describe('secondaryDisplayRect（能力位 + 显示器 → 落位矩形）', () => {
    const cap = { multiDisplay: true, sidecarDisplay: true, virtualDesktopScoped: false };

    it('能力支持 + 有副屏 → 副屏矩形', () => {
        expect(
            secondaryDisplayRect({
                displays: [builtin, sidecar],
                primaryDisplayId: 1,
                capability: cap,
            }),
        ).toEqual({ x: 1440, y: 67, width: 1024, height: 720 });
    });

    it('能力不支持（multiDisplay=false）→ null', () => {
        expect(
            secondaryDisplayRect({
                displays: [builtin, sidecar],
                primaryDisplayId: 1,
                capability: { multiDisplay: false, sidecarDisplay: false, virtualDesktopScoped: false },
            }),
        ).toBeNull();
    });

    it('消费方关掉（enabled=false）→ null；单屏 → null', () => {
        expect(
            secondaryDisplayRect({ displays: [builtin, sidecar], primaryDisplayId: 1, capability: cap, enabled: false }),
        ).toBeNull();
        expect(secondaryDisplayRect({ displays: [builtin], primaryDisplayId: 1, capability: cap })).toBeNull();
    });

    it('显式 displayId 透传（拔了 → null，不退回别的屏）', () => {
        expect(
            secondaryDisplayRect({ displays: [builtin, sidecar], primaryDisplayId: 1, capability: cap, displayId: 99 }),
        ).toBeNull();
        expect(
            secondaryDisplayRect({ displays: [builtin, sidecar], primaryDisplayId: 1, capability: cap, displayId: 2 })
                ?.x,
        ).toBe(1440);
    });
});

describe('placementEnabledFromEnv（off/0/false/current/primary 关，其余开）', () => {
    it('关的值（忽略大小写 / 空白）', () => {
        for (const v of ['off', 'OFF', ' 0 ', 'false', 'current', 'primary']) {
            expect(placementEnabledFromEnv({ X: v }, 'X')).toBe(false);
        }
    });

    it('未设 / 其它值 → 开', () => {
        expect(placementEnabledFromEnv({}, 'X')).toBe(true);
        expect(placementEnabledFromEnv({ X: 'on' }, 'X')).toBe(true);
        expect(placementEnabledFromEnv({ X: '' }, 'X')).toBe(true);
    });
});
