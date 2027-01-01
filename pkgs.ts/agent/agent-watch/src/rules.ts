// rules.ts —— agent 面巡检规则（纯函数：吃快照 → 吐 Finding）。
//
// 五条规则（Work #338 u2）：
//   · stuckSessionRule        会话卡住（标着 running 但很久没新活动）
//   · turnFailedRule          上一轮失败 / 可续（needs-attention 结局；人按的停不算）
//   · askTimeoutRule          待答提问超时
//   · leaseHeartbeatRule      租约（执行者）心跳超时
//   · consecutiveFailuresRule 连续失败达阈值
//
// 判据里的时长阈值一律**显式传**（default-params：超时 / TTL 上限不得有默认）。

import type { Finding, WatchRule } from '@diy-agent/watch';

import type { AgentTurnOutcome, AgentWatchSnapshot, AgentWatchSubject } from './types.js';

/** 需要人管的结局（与 protocol 的 needsAttentionOutcome 同口径；interrupted = 人按的停，不算） */
const ATTENTION_OUTCOMES: ReadonlySet<AgentTurnOutcome> = new Set<AgentTurnOutcome>([
    'truncated',
    'max-steps',
    'filtered',
    'tool-mismatch',
    'failed',
    'stalled',
]);

/** 失败（非「可续」）的结局：严重度更高 */
const FAILURE_OUTCOMES: ReadonlySet<AgentTurnOutcome> = new Set<AgentTurnOutcome>([
    'filtered',
    'tool-mismatch',
    'failed',
    'stalled',
]);

export function isAttentionOutcome(outcome: AgentTurnOutcome): boolean {
    return ATTENTION_OUTCOMES.has(outcome);
}

export function isFailureOutcome(outcome: AgentTurnOutcome): boolean {
    return FAILURE_OUTCOMES.has(outcome);
}

const nameOf = (subject: AgentWatchSubject): string =>
    subject.label !== undefined && subject.label !== '' ? `${subject.label}（${subject.subject}）` : subject.subject;

const minutesOf = (ms: number): string => {
    const minutes = Math.round(ms / 60_000);
    return minutes >= 1 ? `${String(minutes)} 分钟` : `${String(Math.round(ms / 1000))} 秒`;
};

/** 会话卡住：running=true 且距最近活动 ≥ stuckAfterMs */
export function stuckSessionRule(options: { stuckAfterMs: number }): WatchRule<AgentWatchSnapshot> {
    return {
        kind: 'session-stuck',
        check(snapshot, ctx): readonly Finding[] {
            const out: Finding[] = [];
            for (const subject of snapshot.subjects) {
                if (subject.running !== true) continue;
                if (subject.lastActivityAt === undefined) continue;
                const idleMs = ctx.now - subject.lastActivityAt;
                if (idleMs < options.stuckAfterMs) continue;
                out.push({
                    key: `${subject.subject}:session-stuck`,
                    kind: 'session-stuck',
                    subject: subject.subject,
                    severity: 'warn',
                    text: `会话「${nameOf(subject)}」标着在跑但已 ${minutesOf(idleMs)} 无新活动（疑似卡住）`,
                    evidence: {
                        lastActivityAt: subject.lastActivityAt,
                        idleMs,
                        stuckAfterMs: options.stuckAfterMs,
                        ...(subject.botId === undefined ? {} : { botId: subject.botId }),
                    },
                    suggestedAction: '检查上游 / 看门狗状态，必要时中止本轮并重试',
                });
            }
            return out;
        },
    };
}

/** 上一轮失败（或可续：截断 / 撞步数上限）—— 要人管才报 */
export function turnFailedRule(): WatchRule<AgentWatchSnapshot> {
    return {
        kind: 'turn-failed',
        check(snapshot, ctx): readonly Finding[] {
            const out: Finding[] = [];
            for (const subject of snapshot.subjects) {
                const turn = subject.lastTurn;
                if (turn === undefined) continue;
                if (!isAttentionOutcome(turn.outcome)) continue;
                const failure = isFailureOutcome(turn.outcome);
                const detail = turn.message === undefined || turn.message === '' ? '' : `：${turn.message}`;
                out.push({
                    key: `${subject.subject}:turn-failed:${String(turn.endedAt)}`,
                    kind: 'turn-failed',
                    subject: subject.subject,
                    severity: failure ? 'error' : 'warn',
                    text: `会话「${nameOf(subject)}」上一轮异常结束（${turn.outcome}）${detail}`,
                    evidence: {
                        outcome: turn.outcome,
                        endedAt: turn.endedAt,
                        ...(turn.turnId === undefined ? {} : { turnId: turn.turnId }),
                        ageMs: ctx.now - turn.endedAt,
                    },
                    suggestedAction: failure
                        ? '查看本轮失败原因（网关 / 工具 / 看门狗），处理后重发'
                        : '说「继续」可以接着干（或检查步数 / 输出上限）',
                });
            }
            return out;
        },
    };
}

/** 待答提问超时：awaiting 超时 ≥ timeoutMs 的每张提问报一条 */
export function askTimeoutRule(options: { timeoutMs: number }): WatchRule<AgentWatchSnapshot> {
    return {
        kind: 'ask-timeout',
        check(snapshot, ctx): readonly Finding[] {
            const out: Finding[] = [];
            for (const subject of snapshot.subjects) {
                for (const ask of subject.pendingAsks ?? []) {
                    const ageMs = ctx.now - ask.at;
                    if (ageMs < options.timeoutMs) continue;
                    const question =
                        ask.question === undefined || ask.question === '' ? '一条提问还没回答' : ask.question.slice(0, 80);
                    out.push({
                        key: `${subject.subject}:ask-timeout:${ask.askId}`,
                        kind: 'ask-timeout',
                        subject: subject.subject,
                        severity: 'warn',
                        text: `会话「${nameOf(subject)}」有提问已等 ${minutesOf(ageMs)} 没人回答：${question}`,
                        evidence: {
                            askId: ask.askId,
                            at: ask.at,
                            ageMs,
                            timeoutMs: options.timeoutMs,
                            ...(ask.owner === undefined ? {} : { owner: ask.owner }),
                        },
                        suggestedAction: '请人回答或撤回该提问',
                    });
                }
            }
            return out;
        },
    };
}

/** 租约（执行者）心跳超时：heartbeatAt（缺省 assignedAt）距现在 ≥ heartbeatTimeoutMs */
export function leaseHeartbeatRule(options: { heartbeatTimeoutMs: number }): WatchRule<AgentWatchSnapshot> {
    return {
        kind: 'lease-heartbeat',
        check(snapshot, ctx): readonly Finding[] {
            const out: Finding[] = [];
            for (const subject of snapshot.subjects) {
                const lease = subject.lease;
                if (lease === undefined) continue;
                const lastBeatAt = lease.heartbeatAt ?? lease.assignedAt;
                if (lastBeatAt === undefined || lastBeatAt === null) continue;
                const ageMs = ctx.now - lastBeatAt;
                if (ageMs < options.heartbeatTimeoutMs) continue;
                out.push({
                    key: `${subject.subject}:lease-heartbeat`,
                    kind: 'lease-heartbeat',
                    subject: subject.subject,
                    severity: 'warn',
                    text: `会话「${nameOf(subject)}」的执行者租约已 ${minutesOf(ageMs)} 没心跳`,
                    evidence: {
                        workerBotId: lease.workerBotId,
                        lastBeatAt,
                        ageMs,
                        heartbeatTimeoutMs: options.heartbeatTimeoutMs,
                    },
                    suggestedAction: '确认执行者是否还在跑；无响应可换执行者 / 回收',
                });
            }
            return out;
        },
    };
}

/** 连续失败：连续失败轮数 ≥ threshold（threshold 至少 2） */
export function consecutiveFailuresRule(options: { threshold: number }): WatchRule<AgentWatchSnapshot> {
    const threshold = Math.max(2, Math.floor(options.threshold));
    return {
        kind: 'consecutive-failures',
        check(snapshot): readonly Finding[] {
            const out: Finding[] = [];
            for (const subject of snapshot.subjects) {
                const count = subject.consecutiveFailures ?? 0;
                if (count < threshold) continue;
                out.push({
                    key: `${subject.subject}:consecutive-failures`,
                    kind: 'consecutive-failures',
                    subject: subject.subject,
                    severity: 'error',
                    text: `会话「${nameOf(subject)}」已连续失败 ${String(count)} 轮（阈值 ${String(threshold)}）`,
                    evidence: { consecutiveFailures: count, threshold },
                    suggestedAction: '先别自动重试：查清根因（配置 / 网关 / 工具）再继续',
                });
            }
            return out;
        },
    };
}

export interface AgentWatchRuleOptions {
    /** 会话卡住阈值（ms；标着在跑但这么久没活动就报） */
    stuckAfterMs: number;
    /** 待答提问超时阈值（ms） */
    askTimeoutMs: number;
    /** 租约心跳超时阈值（ms） */
    leaseHeartbeatTimeoutMs: number;
    /** 连续失败阈值（≥ 2） */
    consecutiveFailureThreshold: number;
}

/** 五条规则一起装（顺序稳定：卡住 → 上一轮失败 → ask 超时 → 租约心跳 → 连续失败） */
export function agentWatchRules(options: AgentWatchRuleOptions): readonly WatchRule<AgentWatchSnapshot>[] {
    return [
        stuckSessionRule({ stuckAfterMs: options.stuckAfterMs }),
        turnFailedRule(),
        askTimeoutRule({ timeoutMs: options.askTimeoutMs }),
        leaseHeartbeatRule({ heartbeatTimeoutMs: options.leaseHeartbeatTimeoutMs }),
        consecutiveFailuresRule({ threshold: options.consecutiveFailureThreshold }),
    ];
}
