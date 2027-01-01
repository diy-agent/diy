// builtin.ts —— 通用内置规则（业务无关：不认 agent / Work / 房间，只认扫描上下文）。
//
// 现在只有一条 clock-gap（睡眠 / 时钟跳变）：定时扫描的墙钟间隔远超标称周期 ⇒ 机器睡过 /
// 进程被冻过 / 时钟跳过 —— 组合根据此主动对账（数据可能过期）。纯函数判据在 check 里，可直测。

import type { Finding, FindingSeverity, WatchRule } from './types.js';

// default-params-ok: 睡眠 / 时钟跳变判定阈值（后台扫描间隔一类的纯内部调优）
export const DEFAULT_CLOCK_GAP_THRESHOLD_MS = 60_000;

export interface ClockGapRuleOptions {
    /** 超过多久算睡眠 / 时钟跳变（ms；缺省 60_000）；同时要求 > everyMs * 3（抖动不误报） */
    thresholdMs?: number;
    /** 严重度（缺省 'warn'） */
    severity?: FindingSeverity;
}

const secondsOf = (ms: number): string => {
    const seconds = Math.round(ms / 1000);
    return seconds >= 1 ? `${String(seconds)} 秒` : `${String(ms)} 毫秒`;
};

/**
 * 睡眠 / 时钟跳变规则：这次扫描距上次扫描的墙钟间隔 > max(thresholdMs, everyMs * 3) 就报一条。
 *
 * 只吃 watcher 给的 ctx.sinceLastScanMs（首次扫描为 null ⇒ 不报）；不关心快照形状。
 * 报一次后下一轮正常扫描会把它消解（一次性事件，不是持续状态）。
 */
export function clockGapRule(options: ClockGapRuleOptions = {}): WatchRule<unknown> {
    // default-params-ok: 睡眠 / 时钟跳变判定阈值（后台扫描间隔一类的纯内部调优）
    const thresholdMs = options.thresholdMs ?? DEFAULT_CLOCK_GAP_THRESHOLD_MS;
    // default-params-ok: 通知严重度缺省（纯内部调优；不是危险参数）
    const severity = options.severity ?? 'warn';
    return {
        kind: 'clock-gap',
        check(_snapshot, ctx): readonly Finding[] {
            if (ctx.sinceLastScanMs === null) return [];
            const threshold = Math.max(thresholdMs, ctx.everyMs * 3);
            if (ctx.sinceLastScanMs <= threshold) return [];
            return [
                {
                    key: `${ctx.watcher}:clock-gap`,
                    kind: 'clock-gap',
                    subject: ctx.watcher,
                    severity,
                    text:
                        `扫描间隔 ${secondsOf(ctx.sinceLastScanMs)}，远超预期周期 ${secondsOf(ctx.everyMs)}` +
                        `（阈值 ${secondsOf(threshold)}）—— 机器可能睡眠过 / 时钟跳变`,
                    evidence: {
                        sinceLastScanMs: ctx.sinceLastScanMs,
                        everyMs: ctx.everyMs,
                        thresholdMs: threshold,
                    },
                    suggestedAction: '醒来后先主动对账（数据可能过期）再继续',
                },
            ];
        },
    };
}
