// rules.test.ts —— agent 面规则（纯函数）：卡住 / 上一轮失败 / ask 超时 / 租约心跳 / 连续失败。
import { describe, expect, it } from 'vitest';

import type { WatchRuleContext } from '@diy-agent/watch';

import {
    agentWatchRules,
    askTimeoutRule,
    consecutiveFailuresRule,
    isAttentionOutcome,
    leaseHeartbeatRule,
    stuckSessionRule,
    turnFailedRule,
    type AgentWatchSnapshot,
    type AgentWatchSubject,
} from '../src/index';

const NOW = 100_000_000;
const ctx: WatchRuleContext = { now: NOW, watcher: 'agent', everyMs: 60_000, sinceLastScanMs: 60_000 };

const subject = (over: Partial<AgentWatchSubject> = {}): AgentWatchSubject => ({
    subject: 'chat-1',
    label: '房间一',
    ...over,
});

const snapshot = (...subjects: AgentWatchSubject[]): AgentWatchSnapshot => ({ at: NOW, subjects });

describe('stuckSessionRule', () => {
    it('running 且久无活动 → session-stuck；idle 未超阈值 / 没在跑不报', () => {
        const rule = stuckSessionRule({ stuckAfterMs: 300_000 });
        expect(rule.check(snapshot(subject({ running: true, lastActivityAt: NOW - 299_000 })), ctx)).toEqual([]);
        expect(rule.check(snapshot(subject({ running: false, lastActivityAt: NOW - 10_000_000 })), ctx)).toEqual([]);
        const findings = rule.check(snapshot(subject({ running: true, lastActivityAt: NOW - 600_000 })), ctx);
        expect(findings).toHaveLength(1);
        expect(findings[0]?.kind).toBe('session-stuck');
        expect(findings[0]?.key).toBe('chat-1:session-stuck');
        expect(findings[0]?.evidence?.['idleMs']).toBe(600_000);
    });
});

describe('turnFailedRule', () => {
    it('needs-attention 结局才报：failed 是 error，truncated 是 warn，interrupted/done 不报', () => {
        const rule = turnFailedRule();
        expect(isAttentionOutcome('interrupted')).toBe(false);
        expect(isAttentionOutcome('done')).toBe(false);
        expect(
            rule.check(snapshot(subject({ lastTurn: { outcome: 'interrupted', endedAt: NOW - 1000 } })), ctx),
        ).toEqual([]);
        expect(rule.check(snapshot(subject({ lastTurn: { outcome: 'done', endedAt: NOW - 1000 } })), ctx)).toEqual(
            [],
        );

        const failed = rule.check(snapshot(subject({ lastTurn: { outcome: 'failed', endedAt: NOW - 1000 } })), ctx);
        expect(failed[0]?.severity).toBe('error');
        expect(failed[0]?.key).toBe(`chat-1:turn-failed:${String(NOW - 1000)}`);

        const truncated = rule.check(
            snapshot(subject({ lastTurn: { outcome: 'truncated', endedAt: NOW - 1000 } })),
            ctx,
        );
        expect(truncated[0]?.severity).toBe('warn');
    });
});

describe('askTimeoutRule', () => {
    it('超时的待答提问逐条报（key 带 askId）；未超时不报', () => {
        const rule = askTimeoutRule({ timeoutMs: 300_000 });
        const asks = [
            { askId: 'a1', at: NOW - 600_000, question: '要不要重启？' },
            { askId: 'a2', at: NOW - 60_000, question: '刚问的' },
        ];
        const findings = rule.check(snapshot(subject({ pendingAsks: asks })), ctx);
        expect(findings).toHaveLength(1);
        expect(findings[0]?.key).toBe('chat-1:ask-timeout:a1');
        expect(findings[0]?.text).toContain('要不要重启');
        expect(findings[0]?.evidence?.['ageMs']).toBe(600_000);
    });
});

describe('leaseHeartbeatRule', () => {
    it('心跳超时（heartbeatAt 缺省用 assignedAt）→ lease-heartbeat；有新鲜心跳不报', () => {
        const rule = leaseHeartbeatRule({ heartbeatTimeoutMs: 120_000 });
        expect(
            rule.check(
                snapshot(subject({ lease: { workerBotId: 'b1', heartbeatAt: NOW - 60_000, assignedAt: 0 } })),
                ctx,
            ),
        ).toEqual([]);
        const stale = rule.check(
            snapshot(subject({ lease: { workerBotId: 'b1', heartbeatAt: null, assignedAt: NOW - 600_000 } })),
            ctx,
        );
        expect(stale).toHaveLength(1);
        expect(stale[0]?.kind).toBe('lease-heartbeat');
        expect(stale[0]?.evidence?.['workerBotId']).toBe('b1');
    });
});

describe('consecutiveFailuresRule', () => {
    it('连续失败达阈值 → consecutive-failures；阈值下限 2', () => {
        const rule = consecutiveFailuresRule({ threshold: 3 });
        expect(rule.check(snapshot(subject({ consecutiveFailures: 2 })), ctx)).toEqual([]);
        const findings = rule.check(snapshot(subject({ consecutiveFailures: 3 })), ctx);
        expect(findings).toHaveLength(1);
        expect(findings[0]?.severity).toBe('error');

        const floor = consecutiveFailuresRule({ threshold: 1 });
        expect(floor.check(snapshot(subject({ consecutiveFailures: 2 })), ctx)).toHaveLength(1);
        expect(floor.check(snapshot(subject({ consecutiveFailures: 1 })), ctx)).toEqual([]);
    });
});

describe('agentWatchRules', () => {
    it('五条规则一起装，按快照产出对应 finding', () => {
        const rules = agentWatchRules({
            stuckAfterMs: 300_000,
            askTimeoutMs: 300_000,
            leaseHeartbeatTimeoutMs: 120_000,
            consecutiveFailureThreshold: 2,
        });
        expect(rules.map((rule) => rule.kind)).toEqual([
            'session-stuck',
            'turn-failed',
            'ask-timeout',
            'lease-heartbeat',
            'consecutive-failures',
        ]);
        const all = snapshot(
            subject({
                running: true,
                lastActivityAt: NOW - 600_000,
                lastTurn: { outcome: 'failed', endedAt: NOW - 1000 },
                pendingAsks: [{ askId: 'a1', at: NOW - 600_000 }],
                lease: { workerBotId: 'b1', heartbeatAt: NOW - 300_000 },
                consecutiveFailures: 2,
            }),
        );
        const findings = rules.flatMap((rule) => [...rule.check(all, ctx)]);
        expect(findings.map((finding) => finding.kind).sort()).toEqual([
            'ask-timeout',
            'consecutive-failures',
            'lease-heartbeat',
            'session-stuck',
            'turn-failed',
        ]);
    });
});
