// statusMotion.tsx —— 状态图标的「在跑」动效偏好（全应用共用一份）。
//
// 2026-12-22 用户：呼吸/光晕这些样式在 Theme 面板里统一调（u9），
// 标题栏状态图标（ChatStatusChips）与左侧导航图标（ChatName/StatusGlyph）读同一份偏好（u8）。
//
// 三种：
//   · breathe —— 图标 opacity 呼吸 + 同色 drop-shadow 光晕（animate-pulse + .wb-status-glow）
//   · ping    —— 图标背后一圈扩散环（animate-ping）
//   · spin    —— 绕图标转的 conic-gradient 光晕环（.wb-status-spin，见 styles.css）

import { Activity, type LucideIcon } from 'lucide-react';
import * as React from 'react';

export type StatusMotion = 'breathe' | 'ping' | 'spin';

export const STATUS_MOTIONS: readonly (readonly [StatusMotion, string])[] = [
    ['breathe', '呼吸'],
    ['ping', '扩散'],
    ['spin', '旋转'],
];

const KEY = 'diy2:chat-status.motion';

function load(): StatusMotion {
    try {
        const raw = localStorage.getItem(KEY);
        if (raw === 'breathe' || raw === 'ping' || raw === 'spin') return raw;
    } catch {
        /* 存储不可用：用缺省 */
    }
    return 'breathe';
}

let current: StatusMotion = load();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function setStatusMotion(next: StatusMotion): void {
    current = next;
    try {
        localStorage.setItem(KEY, next);
    } catch {
        /* 存储不可用：本次会话仍生效 */
    }
    for (const listener of listeners) listener();
}

export function useStatusMotion(): StatusMotion {
    return React.useSyncExternalStore(subscribe, () => current, () => current);
}

/**
 * 把一个图标画成「在跑」的样子（按当前偏好或显式 motion 选一种动效）。
 * 颜色由外层（text-emerald-500 或 currentColor）决定。
 */
export function StatusMotionMark({
    motion,
    icon: Icon = Activity,
    iconClass = 'size-3.5',
    strokeWidth,
}: {
    motion?: StatusMotion;
    icon?: LucideIcon;
    iconClass?: string;
    strokeWidth?: number;
}): React.JSX.Element {
    const stored = useStatusMotion();
    const m = motion ?? stored;
    if (m === 'ping') {
        return (
            <span className="relative inline-flex shrink-0 items-center justify-center">
                <span aria-hidden className="absolute inset-0 animate-ping rounded-full bg-emerald-500/40" />
                <Icon aria-hidden className={iconClass} strokeWidth={strokeWidth} />
            </span>
        );
    }
    if (m === 'spin') {
        return (
            <span className="wb-status-spin relative inline-flex shrink-0 items-center justify-center">
                <Icon aria-hidden className={iconClass} strokeWidth={strokeWidth} />
            </span>
        );
    }
    return <Icon aria-hidden className={`${iconClass} animate-pulse wb-status-glow`} strokeWidth={strokeWidth} />;
}
