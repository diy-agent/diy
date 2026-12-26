// placement.ts —— 副屏落位（纯函数层：不 import electron，单测直跑）。
//
// 公共能力（2026-12-27 从 consumer 上移）：选副屏 + 窗口几何 + 能力判定。
//
// 选屏**不看显示器 label 文字**（「随航|sidecar|ipad」这类正则会随系统语言 / 设备命名漂，
// 换一台 pad 就失效）：只用系统事实 ——
//   ① 显式 displayId（配置 / 参数给定）：命中才用，没命中返回 null（拔了不乱猜）；
//   ② 非主屏里优先 `internal !== true`（外接屏 / 随航副屏都满足，Electron 给的系统属性）；
//   ③ 兜底取第一个非主屏；单屏 → null（退回默认窗口位置）。
//
// 平台能不能落副屏由 `@diy-agent/os` 的能力位 `os.caps.windowPlacement` 说
//（平台差异只在 os 策略层，业务不读 `process.platform`；调用方也可显式传 capability 做单测）。
//
// 几何（沿用既有 sidecar 口径）：宽度占满该屏（掉到布局断点以下会破版），
// 高度内缩 48 并垂直居中（恰好等于屏高会被 macOS 判成「出生即已 zoom」）；
// Electron 的 display.bounds 已是左上原点 DIP，无需再翻 AppKit 坐标。

import { os, type WindowPlacementCapability } from '@diy-agent/os';

/** 显示器几何（Electron `Display.bounds` 的结构子集：单测不用 electron 类型） */
export interface DisplayBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** 显示器（Electron `Display` 的结构子集；`internal` 是系统属性，随航 / 外接屏为 false） */
export interface DisplayLike {
    id: number;
    bounds: DisplayBounds;
    /** 是否内建屏（Electron `Display.internal`）；缺省 = 未知（按非内建候补处理） */
    internal?: boolean;
}

/** 窗口矩形（DIP，左上原点） */
export interface WindowRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/** 高度内缩（等于屏高会被系统判成出生即 zoom） */
export const PLACEMENT_HEIGHT_INSET = 48;
/** 内缩后的最小窗口高度 */
export const PLACEMENT_MIN_HEIGHT = 320;

/** 某块屏上的窗口几何：宽占满、高内缩居中、左上原点。 */
export function placementRectOf(
    display: DisplayLike,
    options?: { heightInset?: number; minHeight?: number },
): WindowRect {
    const b = display.bounds;
    const width = Math.max(1, Math.round(b.width));
    const inset = options?.heightInset ?? PLACEMENT_HEIGHT_INSET;
    const minHeight = options?.minHeight ?? PLACEMENT_MIN_HEIGHT;
    const height = Math.max(minHeight, Math.round(b.height) - inset);
    return {
        x: Math.round(b.x),
        y: Math.round(b.y + Math.max(0, Math.floor((b.height - height) / 2))),
        width,
        height,
    };
}

/**
 * 选副屏：显式 displayId → 非主屏里的非内建屏 → 第一个非主屏 → null（单屏）。
 * **不看 label 文字**（设备名 / 系统语言会变，换一台 pad 就猜不中）。
 */
export function pickSecondaryDisplay<T extends DisplayLike>(
    displays: readonly T[],
    primaryId: number,
    options?: { displayId?: number },
): T | null {
    if (options?.displayId !== undefined) {
        // 显式指定：命中才用（拔掉的显示器不退回猜——那会把窗口落回不想落的地方）
        return displays.find((d) => d.id === options.displayId) ?? null;
    }
    const others = displays.filter((d) => d.id !== primaryId);
    if (others.length === 0) return null;
    return others.find((d) => d.internal !== true) ?? others[0] ?? null;
}

/** 环境变量开关：off / 0 / false / current / primary → 关（不落副屏）；其余（含未设）→ 开 */
export function placementEnabledFromEnv(
    env: Readonly<Record<string, string | undefined>>,
    envName: string,
): boolean {
    const raw = (env[envName] ?? '').trim().toLowerCase();
    return !(raw === 'off' || raw === '0' || raw === 'false' || raw === 'current' || raw === 'primary');
}

/** 副屏落位输入 */
export interface SecondaryPlacementInput {
    displays: readonly DisplayLike[];
    primaryDisplayId: number;
    /** false = 不落副屏（消费方开关，如环境变量）；缺省 true */
    enabled?: boolean;
    /** 显式指定显示器 id（见 pickSecondaryDisplay） */
    displayId?: number;
    /** 缺省取 `os.caps.windowPlacement`（单测可显式传） */
    capability?: WindowPlacementCapability;
    heightInset?: number;
    minHeight?: number;
}

/**
 * 平台能力 + 显示器 → 副屏落位矩形。
 * 不适用（能力不支持 / 关掉 / 单屏 / 显式指定屏不在）→ null（调用方退回默认窗口位置）。
 */
export function secondaryDisplayRect(input: SecondaryPlacementInput): WindowRect | null {
    if (input.enabled === false) return null;
    const capability = input.capability ?? os.caps.windowPlacement;
    if (!capability.multiDisplay) return null;
    const target = pickSecondaryDisplay(input.displays, input.primaryDisplayId, { displayId: input.displayId });
    if (target === null) return null;
    return placementRectOf(target, { heightInset: input.heightInset, minHeight: input.minHeight });
}
