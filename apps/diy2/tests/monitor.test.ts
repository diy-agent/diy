// monitor.test.ts —— 前端监控（RUM）的配置裁决与长任务判据（u58）。
//
// 这一层的验收标准不是「能上报」，而是三条**不许出错**的边界：
//   M1 没配 DSN ⇒ 完全不启用（不初始化、不挂钩子、不多一个请求）
//   M2 DSN 空白 / 形状不对 ⇒ 同样不启用（别把 " " 当成配置）
//   M3 environment / release 一定带上（否则 lab 与生产的同一个错误糊成一条）
//   M4 长任务描述里必须有人能读懂的量级（秒）与原因（主线程被占）

import { describe, expect, it } from 'vitest';

import { longTaskMessage, monitorConfigOf, shouldReportHang } from '../src/lib/monitor';
import { liveMonitorConfig, monitorConfigOf as serverMonitorConfigOf } from '@diy-agent/diy2-runtime';
import type { Diy2Config } from '@diy-agent/diy2-runtime';

const config = { env: 'dev', launch: 'lab' } as unknown as Diy2Config;

describe('monitorConfigOf（前端解析 /api/info）', () => {
    it('M1 没有 monitor 字段 ⇒ undefined（= 不启用）', () => {
        expect(monitorConfigOf({ app: 'diy2' })).toBeUndefined();
        expect(monitorConfigOf(null)).toBeUndefined();
        expect(monitorConfigOf({ monitor: null })).toBeUndefined();
    });

    it('M2 dsn 空白 ⇒ 不启用', () => {
        expect(monitorConfigOf({ monitor: { dsn: '   ', environment: 'dev', release: 'x' } })).toBeUndefined();
    });

    it('M3 带上 environment / release', () => {
        expect(
            monitorConfigOf({ monitor: { dsn: 'http://k@localhost:8765/1', environment: 'dev', release: 'lab' } }),
        ).toEqual({
            dsn: 'http://k@localhost:8765/1',
            environment: 'dev',
            release: 'lab',
        });
    });
});

describe('monitorConfigOf（服务端裁决）', () => {
    it('M1 没配 DIY_SENTRY_DSN ⇒ null', () => {
        expect(serverMonitorConfigOf({}, config)).toBeNull();
        expect(serverMonitorConfigOf({ DIY_SENTRY_DSN: '  ' }, config)).toBeNull();
    });

    it('M3 配了就带环境与版本；DIY_RELEASE 可覆盖', () => {
        expect(serverMonitorConfigOf({ DIY_SENTRY_DSN: 'http://k@h/1' }, config)).toEqual({
            dsn: 'http://k@h/1',
            environment: 'dev',
            release: 'lab',
        });
        expect(
            serverMonitorConfigOf({ DIY_SENTRY_DSN: 'http://k@h/1', DIY_RELEASE: '0.1.1+abc' }, config)?.release,
        ).toBe('0.1.1+abc');
    });
});

describe('liveMonitorConfig（/api/info 的取值器）', () => {
    it('显式 DSN 同步就有（不用等异步刷新）', () => {
        const live = liveMonitorConfig({ DIY_SENTRY_DSN: 'http://k@h/1' }, config);
        expect(live.get()?.dsn).toBe('http://k@h/1');
    });

    it('什么都没有 ⇒ null（不抛）', () => {
        const live = liveMonitorConfig({}, {
            env: 'dev',
            launch: 'lab',
            deviceHome: '/nonexistent\u0000diy2',
        } as unknown as Diy2Config);
        expect(live.get()).toBeNull();
    });
});

describe('longTaskMessage', () => {
    it('M4 说出秒级量级与原因', () => {
        expect(longTaskMessage(1500)).toBe('UI 卡顿 1.5s（主线程被占）');
        expect(longTaskMessage(12_000)).toBe('UI 卡顿 12.0s（主线程被占）');
    });
});

describe('shouldReportHang', () => {
    it('M5 够长才报；首次（没有上次）立刻允许', () => {
        expect(shouldReportHang(400, Number.POSITIVE_INFINITY)).toBe(false);
        expect(shouldReportHang(1500, Number.POSITIVE_INFINITY)).toBe(true);
        // 10 秒内的第二波不重复报
        expect(shouldReportHang(1500, 3000)).toBe(false);
        expect(shouldReportHang(1500, 10_001)).toBe(true);
    });
});
