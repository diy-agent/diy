// alerts-wake-ask.test.ts —— Work #331 三个服务端纯模块的单元测试：
//   · wake-watch（休眠 / 时钟跳变知情）
//   · ask-escalation（ask 超时升级 + 待重启 ask）
//   · alerts（提醒账本去重 / 过期 + 轮次失败的提醒判据）

import { describe, expect, it } from 'vitest';
import type { TurnEndReason } from '@diy-agent/protocol';
import { AlertLedger, alertForTurnFailure, abnormalOutcomeText, isAbnormalOutcome } from '../server/alerts';
import {
    AskEscalationTracker,
    DEFAULT_ASK_ESCALATION_POLICY,
    escalationDecision,
    escalationText,
    pendingRestartAskInput,
} from '../server/ask-escalation';
import { createWakeWatch, detectWakeGap, type WakeGap } from '../server/wake-watch';

describe('wake-watch：服务端感知睡眠 / 时钟跳变', () => {
    it('间隔正常（< threshold）不判跳变；远超标称间隔才判', () => {
        expect(detectWakeGap({ lastTickAt: 1000, now: 16_000, intervalMs: 15_000, thresholdMs: 60_000 })).toBeUndefined();
        expect(detectWakeGap({ lastTickAt: 1000, now: 30_000, intervalMs: 15_000, thresholdMs: 60_000 })).toBeUndefined();
        // 睡了 10 分钟：gap 远大于阈值
        expect(detectWakeGap({ lastTickAt: 1000, now: 601_000, intervalMs: 15_000, thresholdMs: 60_000 })).toBe(600_000);
        // 阈值下限也要求至少 3 倍标称间隔（心跳抖动不误报）
        expect(detectWakeGap({ lastTickAt: 0, now: 20_000, intervalMs: 10_000, thresholdMs: 1000 })).toBeUndefined();
    });

    it('createWakeWatch：心跳正常不回调；时钟跳变回调一次并带 gap', () => {
        let now = 0;
        const calls: WakeGap[] = [];
        const watch = createWakeWatch({
            intervalMs: 15_000,
            thresholdMs: 60_000,
            now: () => now,
            setTimer: () => 0 as unknown as ReturnType<typeof setInterval>,
            clearTimer: () => undefined,
            onWake: (gap) => calls.push(gap),
        });
        watch.start();
        now = 15_000;
        expect(watch.check()).toBeUndefined();
        now = 15_000 + 600_000; // 睡了 10 分钟
        const gap = watch.check();
        expect(gap?.gapMs).toBe(600_000);
        expect(calls).toHaveLength(1);
        // 醒来后恢复正常心跳：不再重复报告
        now += 15_000;
        watch.check();
        expect(calls).toHaveLength(1);
        watch.stop();
    });
});

describe('ask-escalation：ask 卡超时升级（D1）', () => {
    const policy = DEFAULT_ASK_ESCALATION_POLICY;

    it('未到 firstMs 不提醒；到 firstMs 提 level 1；到 secondMs 升级 level 2', () => {
        expect(escalationDecision({ ageMs: 60_000, state: { level: 0 }, now: 0, policy })).toBeUndefined();
        expect(escalationDecision({ ageMs: 5 * 60_000, state: { level: 0 }, now: 0, policy })).toEqual({
            level: 1,
            repeat: false,
        });
        expect(escalationDecision({ ageMs: 16 * 60_000, state: { level: 0 }, now: 0, policy })).toEqual({
            level: 2,
            repeat: false,
        });
        expect(escalationDecision({ ageMs: 16 * 60_000, state: { level: 1, lastNotifiedAt: 0 }, now: 0, policy })).toEqual({
            level: 2,
            repeat: false,
        });
    });

    it('到过 level 2 之后按 repeatMs 重复强提醒', () => {
        expect(
            escalationDecision({ ageMs: 20 * 60_000, state: { level: 2, lastNotifiedAt: 0 }, now: 60_000, policy }),
        ).toBeUndefined();
        expect(
            escalationDecision({
                ageMs: 50 * 60_000,
                state: { level: 2, lastNotifiedAt: 0 },
                now: policy.repeatMs,
                policy,
            }),
        ).toEqual({ level: 2, repeat: true });
    });

    it('tracker：同一条 ask 按时间推进只提三次（5m → 15m → +30m），已答后被清掉', () => {
        const tracker = new AskEscalationTracker(policy);
        const ask = { askId: 'ask-1', chatId: 'chat-1', at: 0, question: '要重启吗？' };
        // 第 1 分钟：没到点
        expect(tracker.scan([ask], 60_000)).toEqual([]);
        // 第 5 分钟：level 1
        const first = tracker.scan([ask], 5 * 60_000);
        expect(first).toHaveLength(1);
        expect(first[0]).toMatchObject({ askId: 'ask-1', level: 1, repeat: false });
        expect(tracker.levelOf('ask-1')).toBe(1);
        // 第 6 分钟：同级不重复
        expect(tracker.scan([ask], 6 * 60_000)).toEqual([]);
        // 第 16 分钟：升级 level 2
        const second = tracker.scan([ask], 16 * 60_000);
        expect(second[0]).toMatchObject({ level: 2, repeat: false });
        // 第 20 分钟：不重复
        expect(tracker.scan([ask], 20 * 60_000)).toEqual([]);
        // 第 16m + 30m：重复强提醒
        const third = tracker.scan([ask], 46 * 60_000);
        expect(third[0]).toMatchObject({ level: 2, repeat: true });
        // 回答后（不在 pending 里）→ 状态清掉
        expect(tracker.scan([], 47 * 60_000)).toEqual([]);
        expect(tracker.levelOf('ask-1')).toBe(0);
    });

    it('escalationText 写出等待分钟数与题干', () => {
        const text = escalationText({
            askId: 'a',
            chatId: 'c',
            question: 'gh 认证失效，重新登录好了吗？',
            ageMs: 10 * 60_000,
            level: 1,
            repeat: false,
        });
        expect(text.title).toContain('10 分钟');
        expect(text.body).toBe('gh 认证失效，重新登录好了吗？');
    });

    it('待重启 ask（D3）走同一张卡：题干带 commit、两个选项', () => {
        const input = pendingRestartAskInput({ commit: 'abc1234', note: 'PR #1427' });
        expect('questions' in input).toBe(true);
        const questions = (input as { questions: Array<{ question: string; options?: Array<{ value: string }> }> }).questions;
        expect(questions[0]!.question).toContain('abc1234');
        expect(questions[0]!.question).toContain('重启');
        expect(questions[0]!.options?.map((option) => option.value)).toEqual(['restart', 'later']);
        expect((input as { note?: string }).note).toContain('PR #1427');
    });
});

describe('alerts：提醒账本 + 轮次失败提醒', () => {
    it('同 id 去重；TTL 过期与数量上限会裁剪', () => {
        let now = 1_000_000;
        const ledger = new AlertLedger({ ttlMs: 1000, max: 2, now: () => now });
        const a = ledger.add({ id: 'a', kind: 'wake', level: 'info', title: '醒来', at: now });
        expect(a).toBeDefined();
        expect(ledger.add({ id: 'a', kind: 'wake', level: 'info', title: '醒来', at: now })).toBeUndefined();
        ledger.add({ id: 'b', kind: 'turn-failed', level: 'warn', title: '失败', at: now });
        ledger.add({ id: 'c', kind: 'ask-escalated', level: 'urgent', title: '提问', at: now });
        expect(ledger.list().map((x) => x.id)).toEqual(['b', 'c']);
        // 过 TTL 全裁掉
        now += 2000;
        expect(ledger.list()).toEqual([]);
    });

    it('remove 按谓词删（ask 被答后它对应的升级提醒不再需要）', () => {
        const ledger = new AlertLedger({ now: () => 1000 });
        ledger.add({ id: 'x', kind: 'ask-escalated', level: 'warn', title: '等回答', askId: 'ask-1', at: 1000 });
        ledger.add({ id: 'y', kind: 'turn-failed', level: 'warn', title: '失败', at: 1000 });
        expect(ledger.remove((alert) => alert.kind === 'ask-escalated' && alert.askId === 'ask-1')).toBe(true);
        expect(ledger.list().map((x) => x.id)).toEqual(['y']);
    });

    it('轮次异常结局 → 提醒（error 最急；completed / interrupted 不提醒）', () => {
        const base = { chatId: 'chat:1', chatTitle: 'diy', botId: 'bot:1', turnId: 'turn-1', at: 123 };
        const error: TurnEndReason = { type: 'error' };
        const alert = alertForTurnFailure({ ...base, reason: error });
        expect(alert).toMatchObject({ id: 'turn-failed:chat:1:turn-1:bot:1', kind: 'turn-failed', level: 'urgent' });
        expect(alert?.title).toContain('diy');
        expect(isAbnormalOutcome({ type: 'stalled' })).toBe(true);
        expect(abnormalOutcomeText({ type: 'stalled', awaiting: 'model-stream', idleMs: 120_000 })).toContain('120s');
        expect(alertForTurnFailure({ ...base, reason: { type: 'completed' } })).toBeUndefined();
        expect(alertForTurnFailure({ ...base, reason: { type: 'interrupted' } })).toBeUndefined();
    });
});
