// tests/goUsage.test.ts —— opencode-go 限额 meter 的界面判据（纯函数）。
//
// 锁四件事：
//   ① 只有 `opencode-go` 的模型才认到账号（account@provider/model 三段式）；
//   ② 提醒条件 = status=rate-limited 或 percent>=90，多个窗口命中取最严的（rate-limited 优先）；
//   ③ 三色档：rate-limited 红、>=90 黄、其余绿；
//   ④ resetsAt 格式化输出本地时间（解析不了返原串）。

import { describe, expect, it } from 'vitest';

import type { GoUsageAccountPayload } from '@diy-agent/chat-transport-rpc';

import { formatGoReset, goAccountOf, goAccountUsageOf, goLimitWarningOf, goMeterToneOf } from '../src/goUsage';

function usageOf(partial: Partial<Record<'rolling' | 'weekly' | 'monthly', number>>): GoUsageAccountPayload {
    const meter = (percent: number, status: 'ok' | 'rate-limited' = 'ok') => ({
        status,
        percent,
        resetsAt: '2026-12-28T00:00:00.000Z',
    });
    return {
        account: 'chen56',
        checkedAt: 1,
        meters: {
            rolling: meter(partial.rolling ?? 0),
            weekly: meter(partial.weekly ?? 0, (partial.weekly ?? 0) >= 100 ? 'rate-limited' : 'ok'),
            monthly: meter(partial.monthly ?? 0, (partial.monthly ?? 0) >= 100 ? 'rate-limited' : 'ok'),
        },
    };
}

describe('goAccountOf', () => {
    it('只有 opencode-go 的模型认到账号', () => {
        expect(goAccountOf('chen56@opencode-go/deepseek-v4.1-flash')).toBe('chen56');
        expect(goAccountOf('main@deepseek/deepseek-v4-pro')).toBeUndefined();
        expect(goAccountOf('')).toBeUndefined();
        expect(goAccountOf('nonsense')).toBeUndefined();
    });
});

describe('goLimitWarningOf', () => {
    it('都 ok 且 < 90 ⇒ 不提醒', () => {
        expect(goLimitWarningOf(usageOf({ rolling: 40, weekly: 80, monthly: 89 }))).toBeUndefined();
    });

    it('percent>=90 ⇒ 提醒那个窗口（取最高的）', () => {
        const warning = goLimitWarningOf(usageOf({ rolling: 95, weekly: 91, monthly: 10 }));
        expect(warning?.window).toBe('rolling');
        expect(warning?.label).toBe('5 小时');
        expect(warning?.percent).toBe(95);
    });

    it('rate-limited 永远优先于「快满」', () => {
        const warning = goLimitWarningOf(usageOf({ rolling: 95, weekly: 100 }));
        expect(warning?.window).toBe('weekly');
        expect(warning?.status).toBe('rate-limited');
    });

    it('没有 meters（第一次就 403）⇒ 不提醒', () => {
        expect(goLimitWarningOf({ account: 'chen56', checkedAt: 1, error: 'HTTP 403' })).toBeUndefined();
        expect(goLimitWarningOf(undefined)).toBeUndefined();
    });
});

describe('goAccountUsageOf', () => {
    it('按账号从快照里找', () => {
        const snapshot = { provider: 'opencode-go' as const, at: 1, nextAt: 2, accounts: [usageOf({ monthly: 100 })] };
        expect(goAccountUsageOf(snapshot, 'chen56')?.meters?.monthly.status).toBe('rate-limited');
        expect(goAccountUsageOf(snapshot, 'aug')).toBeUndefined();
        expect(goAccountUsageOf(undefined, 'chen56')).toBeUndefined();
    });
});

describe('goMeterToneOf', () => {
    it('三色档：rate-limited 红 / >=90 黄 / 其余绿', () => {
        expect(goMeterToneOf({ status: 'rate-limited', percent: 100, resetsAt: 'x' })).toBe('bad');
        expect(goMeterToneOf({ status: 'ok', percent: 90, resetsAt: 'x' })).toBe('warn');
        expect(goMeterToneOf({ status: 'ok', percent: 89, resetsAt: 'x' })).toBe('ok');
    });
});

describe('formatGoReset', () => {
    it('ISO → 本地 MM-DD HH:mm；解析不了返原串', () => {
        expect(formatGoReset('2026-12-28T00:00:00.000Z')).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/);
        expect(formatGoReset('not-a-date')).toBe('not-a-date');
    });
});
