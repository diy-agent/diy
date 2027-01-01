// AlertNotifier.tsx —— 把服务端「需人注意」的提醒（ActivityFrame.alerts）弹成 OS 通知。
//
// 为什么在页面而「知情」在服务端（Work #331）：判定与提醒都由服务端扫（ask 升级 /
// 轮次失败 / 休眠醒来），页面只做显示器 —— 收到带新 `id` 的提醒就弹一条系统通知。
// 页面被冻结/没开也不影响服务端对账与记录，重连后首帧快照会把没看过的提醒补上。
//
// 首次拿到快照时**只记已见、不弹**：否则每次刷新都会把历史提醒重弹一遍。

import * as React from 'react';

import { useAlerts } from '@diy-agent/entity-chat';
import type { AttentionAlert } from '@diy-agent/protocol';

/** 浏览器 / Electron 的 Notification 能力（不可用时不报错，静默降级） */
function showOsNotification(alert: AttentionAlert): void {
    const Notify = (globalThis as { Notification?: typeof Notification }).Notification;
    if (Notify === undefined) return;
    try {
        const show = (): void => {
            new Notify(alert.title, {
                body: alert.body ?? '',
                tag: alert.id,
                ...(alert.level === 'urgent' ? { requireInteraction: true } : {}),
            } as NotificationOptions);
        };
        if (Notify.permission === 'granted') {
            show();
            return;
        }
        if (Notify.permission === 'default') {
            void Notify.requestPermission().then((permission) => {
                if (permission === 'granted') show();
            });
        }
    } catch {
        /* 通知不可用：静默降级（界面里仍有提醒） */
    }
}

/**
 * 订阅实例级提醒并弹 OS 通知（无 UI 输出）。
 *
 * 挂在壳里一次就够；`seen` 用 ref 记（不触发渲染）。
 */
export function AlertNotifier(): null {
    const alerts = useAlerts();
    const seen = React.useRef<Set<string> | null>(null);
    React.useEffect(() => {
        if (seen.current === null) {
            // 首帧快照：只记已见，不弹历史
            seen.current = new Set(alerts.map((alert) => alert.id));
            return;
        }
        const fresh = alerts.filter((alert) => !seen.current!.has(alert.id));
        for (const alert of fresh) {
            seen.current!.add(alert.id);
            showOsNotification(alert);
        }
    }, [alerts]);
    return null;
}
