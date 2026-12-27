// globalErrors.test.ts —— 全局错误捕获统一入口（2026-12-26 批 6 u11/u13）。
//
// 钉住：
//   · window error / unhandledrejection 都汇到同一处上报（dom-incidents → telemetry），
//     归因 app_error，带 message + stack；不自己弹 UI（banner 仍只给外部干扰）；
//   · 懒加载 chunk 失效归 staleChunk guard 管（自动刷新一次），这里不重复上报；
//   · 卸载时把监听摘干净。

import { beforeEach, describe, expect, it } from 'vitest';

import {
    errorFromReason,
    errorFromWindowError,
    installGlobalErrorCapture,
    type GlobalErrorTarget,
} from '../src/lib/global-errors';
import {
    configureDomIncidentTelemetry,
    getDomIncidentView,
    resetDomIncidentsForTest,
    type DomIncidentTelemetry,
} from '../src/lib/dom-incidents';

class FakeTarget implements GlobalErrorTarget {
    readonly listeners = new Map<string, Set<(event: Event) => void>>();

    addEventListener(type: string, listener: (event: Event) => void): void {
        const set = this.listeners.get(type) ?? new Set();
        set.add(listener);
        this.listeners.set(type, set);
    }

    removeEventListener(type: string, listener: (event: Event) => void): void {
        this.listeners.get(type)?.delete(listener);
    }

    emit(type: string, event: unknown): void {
        for (const listener of this.listeners.get(type) ?? []) listener(event as Event);
    }
}

describe('global-errors', () => {
    let target: FakeTarget;
    let sent: DomIncidentTelemetry[];

    beforeEach(() => {
        resetDomIncidentsForTest();
        sent = [];
        configureDomIncidentTelemetry((payload) => sent.push(payload));
        target = new FakeTarget();
    });

    it('window error（TypeError）→ 上报 app_error，带 message + stack，不弹 banner', () => {
        const off = installGlobalErrorCapture(target);
        const error = new TypeError("Cannot read properties of undefined (reading 'length')");
        target.emit('error', { type: 'error', error, message: error.message });

        expect(sent).toHaveLength(1);
        expect(sent[0]?.attribution).toBe('app_error');
        expect(sent[0]?.message).toContain("Cannot read properties of undefined");
        expect(sent[0]?.stack).toContain('TypeError');
        expect(getDomIncidentView().banner).toBeNull();
        off();
    });

    it('unhandledrejection（Error / 字符串）→ 同样汇到同一处', () => {
        const off = installGlobalErrorCapture(target);
        target.emit('unhandledrejection', { type: 'unhandledrejection', reason: new Error('boom-reject') });
        target.emit('unhandledrejection', { type: 'unhandledrejection', reason: 'string-reject' });

        expect(sent).toHaveLength(2);
        expect(sent[0]?.message).toBe('boom-reject');
        expect(sent[1]?.message).toBe('string-reject');
        expect(sent.every((p) => p.attribution === 'app_error')).toBe(true);
        off();
    });

    it('懒加载 chunk 失效 → 跳过（归 staleChunk guard 自动刷新），其它错误照报', () => {
        const off = installGlobalErrorCapture(target);
        const stale = new Error('Failed to fetch dynamically imported module: http://127.0.0.1:5192/assets/x.js');
        target.emit('unhandledrejection', { type: 'unhandledrejection', reason: stale });
        target.emit('error', { type: 'error', error: stale, message: stale.message });
        expect(sent).toHaveLength(0);

        target.emit('error', { type: 'error', error: new Error('real-bug'), message: 'real-bug' });
        expect(sent).toHaveLength(1);
        expect(sent[0]?.message).toBe('real-bug');
        off();
    });

    it('卸载后不再监听', () => {
        const off = installGlobalErrorCapture(target);
        off();
        target.emit('error', { type: 'error', error: new Error('after-off'), message: 'after-off' });
        expect(sent).toHaveLength(0);
    });

    it('无 error/message 的事件（如资源加载失败）不误报；reason 归一', () => {
        const off = installGlobalErrorCapture(target);
        target.emit('error', { type: 'error' });
        expect(sent).toHaveLength(0);
        off();

        expect(errorFromWindowError({ type: 'error' } as unknown as Event)).toBeNull();
        expect(errorFromReason('plain').message).toBe('plain');
        expect(errorFromReason({ code: 500 }).message).toBe('{"code":500}');
    });
});
