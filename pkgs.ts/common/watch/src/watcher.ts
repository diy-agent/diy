// watcher.ts —— 巡检执行器：周期扫描 + seen 去重 + 冷却 + 消解 + 手动 scanOnce。
//
// 口径（Work #338 u1）：
//   · 读快照（readSnapshot）和回调（onFinding / onResolved）由组合根注入 —— 这里不认识任何业务。
//   · seen 去重：同一 key 只在「首见」通知一次；还在就继续更新 lastSeenAt，不重复刷屏。
//   · 冷却：给了 cooldownMs（> 0）时，同一 key 每隔 cooldownMs 再提醒一次（firstSeen=false，
//     带 sinceMs = 距首见多久）；缺省 0 = 不重发（等它消解或变了 key）。
//   · 消解：上一轮还在、这一轮不再出现的 key → onResolved({ lastedMs }) 并从 seen 摘掉
//     （再次出现算新事，重新走首见）。
//   · 扫描串行排队：同一时刻只跑一个（定时与手动不重叠）。

import type { Finding, WatchRule, WatchRuleContext } from './types.js';

/** onFinding 的第二参：这次是首见还是冷却到期后的再提醒 */
export interface WatcherFindingInfo {
    /** true = 这一 key 第一次被看到；false = 冷却到期后的再次提醒 */
    firstSeen: boolean;
    /** 距首见的时长（ms）；firstSeen=true 时为 0 */
    sinceMs: number;
    /** 通知时刻（epoch ms） */
    at: number;
}

/** onResolved 的第二参：这件事持续了多久 */
export interface WatcherResolvedInfo {
    /** 首见时刻（epoch ms） */
    firstSeenAt: number;
    /** 最后一次看到的时刻（epoch ms） */
    lastSeenAt: number;
    /** 持续时长（lastSeenAt - firstSeenAt，ms） */
    lastedMs: number;
    /** 消解发现时刻（= 这一轮扫描时刻，epoch ms） */
    at: number;
}

/** 一轮扫描里的一个错误（读快照 / 规则抛错 / 回调抛错；不中断整轮） */
export interface WatcherError {
    phase: 'snapshot' | 'rule' | 'finding' | 'resolved' | 'scan';
    message: string;
}

export interface WatchScanResult {
    watcher: string;
    /** 本轮扫描时刻（epoch ms） */
    at: number;
    /** 本轮所有发现（已按 key 去重） */
    findings: Finding[];
    /** 本轮真正回调了 onFinding 的（首见 + 冷却到期） */
    notified: Finding[];
    /** 本轮消解的（上一轮还在、这一轮没了） */
    resolved: Finding[];
    /** 被去重 / 冷却抑制掉的数量 */
    suppressed: number;
    errors: WatcherError[];
}

export interface WatchStatus {
    started: boolean;
    /** 上一次扫描时刻；还没扫过 = null */
    lastScanAt: number | null;
    /** 当前还在跟踪（尚未消解）的 key 数 */
    tracked: number;
}

export interface WatcherOptions<S> {
    /** 名字（日志 / 回调 / finding 的 subject 前缀用） */
    name: string;
    /** 扫描周期（ms；正数） */
    everyMs: number;
    /** 当前时刻（缺省 Date.now；测试注入） */
    now?: () => number;
    /** 读快照（只读，可异步）；抛错只记 errors，不让定时器停 */
    readSnapshot: () => S | Promise<S>;
    rules: readonly WatchRule<S>[];
    /** 同一 key 再次提醒的冷却（ms；缺省 0 = 只在首见通知一次） */
    cooldownMs?: number;
    onFinding?: (finding: Finding, info: WatcherFindingInfo) => void | Promise<void>;
    onResolved?: (finding: Finding, info: WatcherResolvedInfo) => void | Promise<void>;
    /** 每轮扫描结束后（含 findings / resolved / 错误）；状态式账本（收件箱）在它上面做 upsert / resolve */
    onScan?: (result: WatchScanResult) => void | Promise<void>;
    onError?: (error: WatcherError) => void;
    /** 定时器注入（测试用；缺省 setInterval / clearInterval） */
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
    clearTimer?: (timer: ReturnType<typeof setInterval>) => void;
}

export interface Watcher {
    readonly name: string;
    /** 起定时器 + 立刻扫一轮（幂等） */
    start(): void;
    /** 停定时器（幂等） */
    stop(): void;
    /** 手动扫一轮（测试 / 对账 / 触发用；串行排队不与在跑的扫描重叠） */
    scanOnce(): Promise<WatchScanResult>;
    status(): WatchStatus;
}

interface SeenEntry {
    finding: Finding;
    firstSeenAt: number;
    lastSeenAt: number;
    lastNotifiedAt: number;
}

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export function createWatcher<S>(options: WatcherOptions<S>): Watcher {
    // default-params-ok: 只读时钟缺省与定时器缺省（纯内部调优；测试注入）
    const now = options.now ?? Date.now;
    // default-params-ok: 后台扫描定时器缺省（纯内部调优；测试注入）
    const setTimer = options.setTimer ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
    // default-params-ok: 后台扫描定时器缺省（纯内部调优；测试注入）
    const clearTimer = options.clearTimer ?? ((timer: ReturnType<typeof setInterval>) => clearInterval(timer));
    // default-params-ok: 冷却缺省 0 = 只首见通知（纯内部调优；不是危险参数）
    const cooldownMs = options.cooldownMs ?? 0;

    const seen = new Map<string, SeenEntry>();
    let started = false;
    let lastScanAt: number | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let chain: Promise<unknown> = Promise.resolve();

    const reportErrors = (errors: WatcherError[]): void => {
        if (options.onError === undefined) return;
        for (const error of errors) {
            try {
                options.onError(error);
            } catch {
                // onError 自己抛错就吞掉：错误上报不能把扫描拖垮
            }
        }
    };

    const notifyFinding = async (
        entry: SeenEntry,
        finding: Finding,
        firstSeen: boolean,
        at: number,
        errors: WatcherError[],
    ): Promise<boolean> => {
        if (options.onFinding === undefined) return false;
        try {
            await options.onFinding(finding, {
                firstSeen,
                sinceMs: firstSeen ? 0 : Math.max(0, at - entry.firstSeenAt),
                at,
            });
            entry.lastNotifiedAt = at;
            return true;
        } catch (cause) {
            errors.push({ phase: 'finding', message: messageOf(cause) });
            return false;
        }
    };

    const doScan = async (): Promise<WatchScanResult> => {
        const at = now();
        const sinceLastScanMs = lastScanAt === null ? null : Math.max(0, at - lastScanAt);
        const errors: WatcherError[] = [];
        const findings: Finding[] = [];
        const notified: Finding[] = [];
        const resolved: Finding[] = [];
        let suppressed = 0;

        let snapshot: S;
        try {
            snapshot = await options.readSnapshot();
        } catch (cause) {
            errors.push({ phase: 'snapshot', message: messageOf(cause) });
            reportErrors(errors);
            // 读不到快照不是「全部消解」：保留 seen，下一轮再判（避免抖动误消解）
            lastScanAt = at;
            return { watcher: options.name, at, findings, notified, resolved, suppressed, errors };
        }

        const ctx: WatchRuleContext = {
            now: at,
            watcher: options.name,
            everyMs: options.everyMs,
            sinceLastScanMs,
        };
        const keys = new Set<string>();
        for (const rule of options.rules) {
            let produced: readonly Finding[];
            try {
                produced = rule.check(snapshot, ctx);
            } catch (cause) {
                errors.push({ phase: 'rule', message: `${rule.kind}: ${messageOf(cause)}` });
                continue;
            }
            for (const finding of produced) {
                if (keys.has(finding.key)) {
                    suppressed += 1;
                    continue;
                }
                keys.add(finding.key);
                findings.push(finding);
            }
        }

        const present = new Set<string>();
        for (const finding of findings) {
            present.add(finding.key);
            const previous = seen.get(finding.key);
            if (previous === undefined) {
                const entry: SeenEntry = { finding, firstSeenAt: at, lastSeenAt: at, lastNotifiedAt: at };
                seen.set(finding.key, entry);
                if (await notifyFinding(entry, finding, true, at, errors)) notified.push(finding);
                continue;
            }
            previous.finding = finding;
            previous.lastSeenAt = at;
            if (cooldownMs > 0 && at - previous.lastNotifiedAt >= cooldownMs) {
                if (await notifyFinding(previous, finding, false, at, errors)) notified.push(finding);
            } else {
                suppressed += 1;
            }
        }

        for (const [key, entry] of seen) {
            if (present.has(key)) continue;
            seen.delete(key);
            resolved.push(entry.finding);
            if (options.onResolved === undefined) continue;
            try {
                await options.onResolved(entry.finding, {
                    firstSeenAt: entry.firstSeenAt,
                    lastSeenAt: entry.lastSeenAt,
                    lastedMs: Math.max(0, entry.lastSeenAt - entry.firstSeenAt),
                    at,
                });
            } catch (cause) {
                errors.push({ phase: 'resolved', message: messageOf(cause) });
            }
        }

        lastScanAt = at;
        const result: WatchScanResult = { watcher: options.name, at, findings, notified, resolved, suppressed, errors };
        if (options.onScan !== undefined) {
            try {
                await options.onScan(result);
            } catch (cause) {
                errors.push({ phase: 'scan', message: messageOf(cause) });
            }
        }
        reportErrors(errors);
        return result;
    };

    /** 串行排队：同一时刻只跑一个扫描；新触发的排在后面（不与在跑的重叠） */
    const enqueue = (): Promise<WatchScanResult> => {
        const run = chain.then(() => doScan());
        chain = run.catch((): undefined => undefined);
        return run;
    };

    return {
        name: options.name,
        start() {
            if (started) return;
            started = true;
            lastScanAt = now();
            timer = setTimer(() => {
                void enqueue().catch((cause: unknown) => {
                    reportErrors([{ phase: 'snapshot', message: messageOf(cause) }]);
                });
            }, options.everyMs);
            (timer as { unref?: () => void }).unref?.();
            // 启动先扫一轮（不吃 sinceLastScanMs 的假跳变：lastScanAt 刚设）
            void enqueue().catch((cause: unknown) => {
                reportErrors([{ phase: 'snapshot', message: messageOf(cause) }]);
            });
        },
        stop() {
            if (!started) return;
            started = false;
            if (timer !== undefined) {
                clearTimer(timer);
                timer = undefined;
            }
            lastScanAt = null;
        },
        scanOnce() {
            return enqueue();
        },
        status() {
            return { started, lastScanAt, tracked: seen.size };
        },
    };
}
