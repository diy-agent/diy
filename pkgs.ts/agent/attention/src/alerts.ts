// alerts.ts —— 「需要人注意」的实例级提醒账本（ask 升级 / 轮次失败 / 休眠醒来）。
//
// 为什么要有它（Work #331）：
//   · 轮次失败、ask 长时间没人答、睡眠醒来 —— 这些事**不一定发生在用户正在看的房间**里，
//     只靠房间时间线里的条目等于「没发生」（4h49m 后才发现就是这么来的）。
//   · 提醒走实例级活动流（`ActivityFrame.alerts`）而不是房间流：活动流是每个页面常驻的
//     那一条，页面再据此弹 OS 通知 / 置顶提示 —— 服务端驱动，页面只是显示器。
//
// 账本只存**最近一小段时间**的提醒（TTL + 数量上限）：它不是事件历史，是「现在仍值得
// 提醒人看一眼」的那一小撮。去重键 `id`（同一件事同一级只存在一条）由调用方给。

import type { AttentionAlert, TurnEndReason } from '@diy-agent/protocol';

/** 一条提醒的输入（id / at 必填；其余同 AttentionAlert） */
export type AlertInput = AttentionAlert;

export interface AlertLedgerOptions {
    /** 提醒保留多久（缺省 2h：够用户离开一阵回来后还能看到） */
    ttlMs?: number;
    /** 最多保留几条（缺省 50） */
    max?: number;
    now?: () => number;
}

// default-params-ok: 纯内部调优（提醒账本保留时长 / 容量上限；不是写副作用）
export const DEFAULT_ALERT_TTL_MS = 2 * 60 * 60 * 1000;
// default-params-ok: 纯内部调优（提醒账本容量上限；不是写副作用）
export const DEFAULT_ALERT_MAX = 50;

/**
 * 提醒账本（进程内）。
 *
 * `add` 按 id 幂等：同一 id 再来一次不新增（返回 undefined），
 * 否则记下并返回新提醒（上限 / TTL 在这里就地裁）。
 */
export class AlertLedger {
    private readonly items = new Map<string, AttentionAlert>();
    private readonly ttlMs: number;
    private readonly max: number;
    private readonly now: () => number;

    constructor(options: AlertLedgerOptions = {}) {
        this.ttlMs = options.ttlMs ?? DEFAULT_ALERT_TTL_MS;
        this.max = options.max ?? DEFAULT_ALERT_MAX;
        this.now = options.now ?? Date.now;
    }

    /** 新增一条（同 id 已存在 → undefined；否则裁剪后返回这条） */
    add(input: AlertInput): AttentionAlert | undefined {
        if (this.items.has(input.id)) return undefined;
        const alert: AttentionAlert = {
            id: input.id,
            kind: input.kind,
            level: input.level,
            title: input.title,
            at: input.at,
            ...(input.body === undefined ? {} : { body: input.body }),
            ...(input.chatId === undefined ? {} : { chatId: input.chatId }),
            ...(input.askId === undefined ? {} : { askId: input.askId }),
        };
        this.items.set(alert.id, alert);
        this.prune();
        return alert;
    }

    /** 当前仍有效的提醒（按 at 升序；调用方拿来放进 ActivityFrame.alerts） */
    list(): AttentionAlert[] {
        this.prune();
        return [...this.items.values()].sort((a, b) => a.at - b.at);
    }

    /** 清掉某条（例：ask 被答了，对应升级提醒不再需要） */
    remove(predicate: (alert: AttentionAlert) => boolean): boolean {
        let removed = false;
        for (const [id, alert] of this.items) {
            if (!predicate(alert)) continue;
            this.items.delete(id);
            removed = true;
        }
        return removed;
    }

    clear(): void {
        this.items.clear();
    }

    private prune(): void {
        const cutoff = this.now() - this.ttlMs;
        for (const [id, alert] of this.items) {
            if (alert.at < cutoff) this.items.delete(id);
        }
        while (this.items.size > this.max) {
            // 最旧的先走（Map 插入序 ≈ 时间序，但保险起见按 at 挑）
            let oldestId: string | undefined;
            let oldestAt = Number.POSITIVE_INFINITY;
            for (const [id, alert] of this.items) {
                if (alert.at < oldestAt) {
                    oldestAt = alert.at;
                    oldestId = id;
                }
            }
            if (oldestId === undefined) break;
            this.items.delete(oldestId);
        }
    }
}

/** 这一轮结局算「异常结束（要人看一眼）」吗（成功与「人按的停」不算） */
export function isAbnormalOutcome(reason: TurnEndReason): boolean {
    switch (reason.type) {
        case 'error':
        case 'unknown':
        case 'stalled':
        // 撞步数上限：活没干完、需人干预 —— 人不在这房间也要被叫到（异常/待干预状态）
        case 'max-steps':
            return true;
        default:
            return false;
    }
}

/** 异常结局 → 一句人话（失败提醒的 body；与 `end-reason.ts` 的口径一致，不重复造词） */
export function abnormalOutcomeText(reason: TurnEndReason): string {
    switch (reason.type) {
        case 'stalled':
            return `本轮失联：${reason.awaiting ?? '无进展'}${reason.idleMs === undefined ? '' : ` 停 ${String(Math.round(reason.idleMs / 1000))}s`}`;
        case 'max-steps':
            return `本轮撞到步数上限（${reason.maxSteps ?? reason.steps ?? '?'} 步）没干完，需人干预（说「继续」接着干或把任务拆小）`;
        case 'unknown':
            return `本轮不明原因中断（${reason.note ?? '原因未知'}）`;
        case 'error':
            return '本轮运行失败';
        default:
            return '本轮异常结束';
    }
}

/**
 * 轮次异常结束 → 一条提醒（`level` 按严重度：error 最急）。
 *
 * 返回 undefined = 这一轮不用提醒（正常结束 / 人按的停）。
 */
export function alertForTurnFailure(input: {
    chatId: string;
    chatTitle: string;
    botId: string;
    turnId: string;
    reason: TurnEndReason;
    at: number;
}): AttentionAlert | undefined {
    if (!isAbnormalOutcome(input.reason)) return undefined;
    return {
        id: `turn-failed:${input.chatId}:${input.turnId}:${input.botId}`,
        kind: 'turn-failed',
        level: input.reason.type === 'error' ? 'urgent' : 'warn',
        title: `${input.chatTitle} · 本轮异常结束`,
        body: abnormalOutcomeText(input.reason),
        chatId: input.chatId,
        at: input.at,
    };
}
