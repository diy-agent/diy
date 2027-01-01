// cost-notices.ts —— 花费异常 → 状态箱（channel='cost'）的扫描装配（Work #347 u5）。
//
// 用户 2027-01-01：「只有异常 cost 才通知，目前不需要限额」。
//   · 异常 = 「我们破坏缓存（bug）」（attr === 'self' 且 appVersion 是当前版本；旧版本不计）；
//   · 条件式（状态式）：同一房间 bug.n > 0 → channel='cost' 的 notice（condition_key = cost:bug:<chatId>）；
//     条件归零（升级后 / 不再有 self）→ applyNotices 自动 resolved；
//   · 判据唯一一份：`costAnomalyByChat` 同时服务 HTTP `/api/cost/analysis?...&summary=1` 与这里的扫描
//     （CostAlertBanner 直接用同一条 notice，见 cost-alert.ts）；
//   · warn（服务商侧丢缓存）不建 notice（用户：只有异常 cost 才通知）；
//   · 不做限额 / 预算 / 阈值类提醒。

import type { ApplyNoticesInput, ApplyNoticesResult, NoticePresent } from '@diy-agent/entity-runtime'; // unit-boundary-ok: app 层组合根直接装配状态箱 notice store（同 watch-wiring 约定）
import type { CostAnalysis } from '@diy-agent/diy-observability';

export interface CostChatAnomaly {
    chatId: string;
    total: number;
    /** 我们破坏缓存（当前版本的 self）次数 / 多付金额 */
    bugN: number;
    wasted: number;
    /** 服务商侧丢缓存（warn；只做展示，不建 notice） */
    warnN: number;
    warnWasted: number;
}

/**
 * 按房间聚合花费异常（**唯一判据**）：scope=chat 时只汇总该房间、scope=all 时汇总全量。
 * 口径与旧 summary 端点一致：bug 只计当前版本（升级后旧版本不再报），warn 计 provider 归因。
 */
export function costAnomalyByChat(
    data: CostAnalysis,
    currentVersion: string,
    onlyChatId?: string,
): Map<string, CostChatAnomaly> {
    const map = new Map<string, CostChatAnomaly>();
    for (const req of data.requests) {
        if (onlyChatId !== undefined && req.chatId !== onlyChatId) continue;
        let entry = map.get(req.chatId);
        if (entry === undefined) {
            entry = { chatId: req.chatId, total: 0, bugN: 0, wasted: 0, warnN: 0, warnWasted: 0 };
            map.set(req.chatId, entry);
        }
        entry.total += 1;
        if (req.attr === 'self' && (currentVersion === '' || req.appVersion === currentVersion)) {
            entry.bugN += 1;
            entry.wasted += req.wasted ?? 0;
        }
        if (req.attr === 'provider') {
            entry.warnN += 1;
            entry.warnWasted += req.wasted ?? 0;
        }
    }
    return map;
}

/** 所有房间汇总（scope=all 的 summary 用）：把 per-chat 结果求和 */
export function sumCostAnomaly(map: ReadonlyMap<string, CostChatAnomaly>): {
    total: number;
    bug: { n: number; wasted: number };
    warn: { n: number; wasted: number };
} {
    let total = 0;
    let bugN = 0;
    let wasted = 0;
    let warnN = 0;
    let warnWasted = 0;
    for (const entry of map.values()) {
        total += entry.total;
        bugN += entry.bugN;
        wasted += entry.wasted;
        warnN += entry.warnN;
        warnWasted += entry.warnWasted;
    }
    return { total, bug: { n: bugN, wasted }, warn: { n: warnN, wasted: warnWasted } };
}

/** 一条 cost 异常 notice 的稳定身份 */
export const costBugNoticeId = (chatId: string): string => `cost:bug:${chatId}`;

export interface CostNoticeWatchDeps {
    store: {
        applyNotices(input: ApplyNoticesInput): Promise<ApplyNoticesResult>;
    };
    /** 复用现有 cost 聚合（app 注入：readCostAnalysis + 当前版本） */
    analyze: () => Promise<{ data: CostAnalysis; currentVersion: string }>;
    broadcastActivity: () => void;
    /** 扫描周期（ms；缺省 60s） */
    intervalMs?: number;
    now?: () => number;
    log?: (level: 'info' | 'warn', text: string, data?: Record<string, unknown>) => void;
}

export interface CostNoticeWatch {
    start(): void;
    stop(): void;
    /** 手动扫一轮（测试 / 对账用） */
    scanOnce(): Promise<{ present: number; resolved: string[]; changed: boolean }>;
}

const COST_WATCH_INTERVAL_MS = 60_000;

function moneyTextOf(usd: number): string {
    return `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`;
}

export function mountCostNoticeWatch(deps: CostNoticeWatchDeps): CostNoticeWatch {
    // default-params-ok: 扫描周期 / 时钟缺省（纯内部调优；测试注入）
    const intervalMs = deps.intervalMs ?? COST_WATCH_INTERVAL_MS;
    // default-params-ok: 只读时钟缺省（纯内部调优；测试注入）
    const now = deps.now ?? Date.now;
    // default-params-ok: 日志缺省空实现（纯内部调优）
    const log = deps.log ?? ((): void => undefined);

    let timer: ReturnType<typeof setInterval> | undefined;
    let scanning = false;

    const scanOnce = async (): Promise<{ present: number; resolved: string[]; changed: boolean }> => {
        if (scanning) return { present: 0, resolved: [], changed: false };
        scanning = true;
        try {
            const { data, currentVersion } = await deps.analyze();
            const byChat = costAnomalyByChat(data, currentVersion);
            const nameById = new Map(data.chats.map((chat) => [chat.id, chat.name] as const));
            const present: NoticePresent[] = [];
            for (const entry of byChat.values()) {
                if (entry.bugN <= 0) continue;
                const chatId = entry.chatId;
                const name = nameById.get(chatId) ?? chatId;
                const wastedText = moneyTextOf(entry.wasted);
                const id = costBugNoticeId(chatId);
                present.push({
                    id,
                    channel: 'cost',
                    kind: 'cost-cache-bug',
                    conditionKey: id,
                    subjectKind: 'chat',
                    subjectId: chatId,
                    title: `花费异常：${name} · 我们破坏缓存 ${String(entry.bugN)} 次（多付 ${wastedText}）`,
                    body:
                        `本会话缓存前缀被我们意外改动 ${String(entry.bugN)} 次，多付 ${wastedText}` +
                        `（只计当前版本；升级后旧版本不再提醒）` +
                        (entry.warnN > 0 ? ` · 另有服务商侧丢缓存 ${String(entry.warnN)} 次（不单独通知）` : ''),
                    level: 'inbox',
                    evidence: {
                        chatId,
                        bugN: entry.bugN,
                        wasted: entry.wasted,
                        warnN: entry.warnN,
                        warnWasted: entry.warnWasted,
                        total: entry.total,
                        currentVersion,
                        costPath: `/cost/chat/${chatId}`,
                    },
                });
            }
            const result = await deps.store.applyNotices({
                at: now(),
                channel: 'cost',
                kinds: ['cost-cache-bug'],
                subjectKinds: ['chat'],
                present,
            });
            if (result.changed) deps.broadcastActivity();
            return { present: present.length, resolved: result.resolvedIds, changed: result.changed };
        } catch (error) {
            log('warn', '[cost-notice] 花费异常扫描失败', {
                error: error instanceof Error ? error.message : String(error),
            });
            return { present: 0, resolved: [], changed: false };
        } finally {
            scanning = false;
        }
    };

    const run = (): void => {
        void scanOnce();
    };

    return {
        start() {
            if (timer !== undefined) return;
            run();
            timer = setInterval(run, intervalMs);
            timer.unref?.();
        },
        stop() {
            if (timer === undefined) return;
            clearInterval(timer);
            timer = undefined;
        },
        scanOnce,
    };
}

