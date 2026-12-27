// goUsage.ts —— opencode-go 套餐限额 meter 的 UI 读口（`usage.goLimit` RPC）。
//
// 三个窗：rolling（5 小时）/ weekly / monthly，各 { status, percent, resetsAt }（#240 调研 §3.B）。
// 一个实例一份快照（按账号）：模型面板 / 输入栏 / 发送前提示共用同一次轮询（30s；页面隐藏不查）。
//
// 判据：
//   · 用**当前生效模型**的 `account@provider/model` 对到账号（provider 必须是 opencode-go）；
//   · 「发送前提示」只在 status=rate-limited 或 percent>=90 时出现（取最严的那个窗口）。

import * as React from 'react';

import type { GoLimitMeterPayload, GoUsageAccountPayload, GoUsageSnapshotPayload } from '@diy-agent/chat-transport-rpc';

import { diy2 } from './store';

export const GO_PROVIDER_ID = 'opencode-go';

export const GO_WINDOWS = [
    { key: 'rolling', label: '5 小时' },
    { key: 'weekly', label: '每周' },
    { key: 'monthly', label: '每月' },
] as const;

/** 到这个百分比就提醒（发送前提示 + amber 条） */
export const GO_WARN_PERCENT = 90;

/** `account@provider/model` → opencode-go 的账号名；不是 opencode-go = undefined */
export function goAccountOf(modelKey: string): string | undefined {
    const at = modelKey.indexOf('@');
    if (at <= 0) return undefined;
    const slash = modelKey.indexOf('/', at + 1);
    if (slash <= at + 1) return undefined;
    if (modelKey.slice(at + 1, slash) !== GO_PROVIDER_ID) return undefined;
    return modelKey.slice(0, at);
}

export function goAccountUsageOf(
    snapshot: GoUsageSnapshotPayload | undefined,
    account: string | undefined,
): GoUsageAccountPayload | undefined {
    if (snapshot === undefined || account === undefined) return undefined;
    return snapshot.accounts.find((item) => item.account === account);
}

export interface GoLimitWarning {
    window: 'rolling' | 'weekly' | 'monthly';
    /** 人说的一句：5 小时 / 每周 / 每月 */
    label: string;
    percent: number;
    status: GoLimitMeterPayload['status'];
    resetsAt: string;
}

function warningRank(warning: GoLimitWarning): number {
    // rate-limited 永远比「快满」更该先报
    return (warning.status === 'rate-limited' ? 1000 : 0) + warning.percent;
}

/** 最该提醒的那个窗口；都 ok 且 < 90 = undefined */
export function goLimitWarningOf(usage: GoUsageAccountPayload | undefined): GoLimitWarning | undefined {
    const meters = usage?.meters;
    if (meters === undefined) return undefined;
    let worst: GoLimitWarning | undefined;
    for (const { key, label } of GO_WINDOWS) {
        const meter = meters[key];
        if (meter.status !== 'rate-limited' && meter.percent < GO_WARN_PERCENT) continue;
        const candidate: GoLimitWarning = {
            window: key,
            label,
            percent: meter.percent,
            status: meter.status,
            resetsAt: meter.resetsAt,
        };
        if (worst === undefined || warningRank(candidate) > warningRank(worst)) worst = candidate;
    }
    return worst;
}

/** ISO 时间 → 本地 `MM-DD HH:mm`（解析不了就返原串） */
export function formatGoReset(iso: string): string {
    const at = Date.parse(iso);
    if (Number.isNaN(at)) return iso;
    const d = new Date(at);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 一条 meter 的颜色档（与三色条同一口径；设计规范的状态四档里的三档） */
export function goMeterToneOf(meter: GoLimitMeterPayload): 'ok' | 'warn' | 'bad' {
    if (meter.status === 'rate-limited') return 'bad';
    if (meter.percent >= GO_WARN_PERCENT) return 'warn';
    return 'ok';
}

// ── 快照轮询（模块级一份：多个组件共用；没人订阅就停） ──────────────

let snapshot: GoUsageSnapshotPayload | undefined;
let errorText: string | undefined;
let timer: ReturnType<typeof setInterval> | undefined;
let inflight: Promise<void> | undefined;
const listeners = new Set<() => void>();

function notify(): void {
    for (const listener of listeners) listener();
}

/** 手动/定时拉一次（同一时刻只发一次 RPC；`refresh` 跳过服务端 60s 缓存） */
export function loadGoUsage(refresh = false): Promise<void> {
    const api = (diy2 as { models?: { goUsage?: (input?: { refresh?: boolean }) => Promise<GoUsageSnapshotPayload> } })
        .models;
    if (api?.goUsage === undefined) return Promise.resolve();
    if (inflight !== undefined) return inflight;
    inflight = api
        .goUsage(refresh ? { refresh: true } : {})
        .then(
            (next) => {
                snapshot = next;
                errorText = undefined;
                notify();
            },
            (cause: unknown) => {
                errorText = cause instanceof Error ? cause.message : String(cause);
                notify();
            },
        )
        .finally(() => {
            inflight = undefined;
        });
    return inflight;
}

export interface GoUsageState {
    snapshot: GoUsageSnapshotPayload | undefined;
    /** 上一次 RPC 失败的原因（成功一次就清） */
    error?: string;
    refresh: () => void;
}

/** 订阅限额快照：首次挂载立刻拉一次，之后 30s 轮询（页面隐藏时跳过） */
export function useGoUsage(): GoUsageState {
    const [, force] = React.useReducer((n: number) => n + 1, 0);
    React.useEffect(() => {
        const listener = (): void => force();
        listeners.add(listener);
        if (timer === undefined) {
            void loadGoUsage();
            timer = setInterval(() => {
                if (typeof document === 'undefined' || !document.hidden) void loadGoUsage();
            }, 30_000);
        }
        return () => {
            listeners.delete(listener);
            if (listeners.size === 0 && timer !== undefined) {
                clearInterval(timer);
                timer = undefined;
            }
        };
    }, []);
    return {
        snapshot,
        ...(errorText === undefined ? {} : { error: errorText }),
        refresh: () => void loadGoUsage(true),
    };
}
