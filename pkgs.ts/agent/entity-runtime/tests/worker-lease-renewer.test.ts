// worker-lease-renewer.test.ts —— worker 租约「宿主自动续租」的行为（#259 u1）。
//
// 钉：
//   1. 事件驱动：首次活动就续；同一窗口（30s）里多次事件只续一次；
//   2. 在跑兜底：startRunning 后每 60s 续一次（即使没事件）；stopRunning 停；
//   3. expired（失联未被接管）可续（交给 store.heartbeat 的口径）；
//   4. 被回收 / 被接管（terminal）后不再续（停定时 + 不再打库）；
//   5. dispose 清定时。

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createWorkerLeaseRenewer } from '../src/worker-lease-renewer';

function setup(options: { status?: string; reject?: unknown } = {}) {
    let clock = 1_000;
    const lease = { id: 'wl-1', fencingToken: 1, status: options.status ?? 'active' };
    const calls: Array<{ leaseId: string; token: number }> = [];
    const renewer = createWorkerLeaseRenewer({
        sessionId: 'sess-1',
        leaseOfSession: () => lease,
        heartbeat: async (input) => {
            calls.push(input);
            if (options.reject !== undefined) throw options.reject;
        },
        now: () => clock,
    });
    return { renewer, lease, calls, advanceClock: (ms: number) => (clock += ms), clock: () => clock };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

afterEach(() => {
    vi.useRealTimers();
});

describe('worker 租约宿主自动续租（#259 u1）', () => {
    it('事件驱动：首次事件立刻续；30s 窗口内多次事件只续一次', async () => {
        const { renewer, calls, advanceClock } = setup();
        renewer.noteActivity();
        await flush();
        expect(calls).toEqual([{ leaseId: 'wl-1', token: 1 }]);

        // 同窗口里连着几个事件（step / 工具 / chat）→ 不再打库
        advanceClock(5_000);
        renewer.noteActivity();
        renewer.noteActivity();
        await flush();
        expect(calls).toHaveLength(1);

        // 过了窗口 → 下一次事件再续
        advanceClock(30_000);
        renewer.noteActivity();
        await flush();
        expect(calls).toHaveLength(2);
        expect(calls[1]).toEqual({ leaseId: 'wl-1', token: 1 });
        renewer.dispose();
    });

    it('在跑兜底：startRunning 后每 60s 续一次；stopRunning 停掉', async () => {
        vi.useFakeTimers();
        const { renewer, calls } = setup();
        renewer.startRunning();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(calls).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(calls).toHaveLength(2);

        renewer.stopRunning();
        await vi.advanceTimersByTimeAsync(180_000);
        expect(calls).toHaveLength(2);
        renewer.dispose();
    });

    it('expired（失联未被接管）仍会尝试续租（续回 active 由 store.heartbeat 决定）', async () => {
        const { renewer, calls } = setup({ status: 'expired' });
        await renewer.renewNow();
        expect(calls).toEqual([{ leaseId: 'wl-1', token: 1 }]);
        renewer.dispose();
    });

    it('被回收 / 被接管（terminal）：不再续，定时也停掉', async () => {
        vi.useFakeTimers();
        const { renewer, calls } = setup({
            reject: new Error('租约已被回收（revoked），不能心跳：wl-1', { cause: { code: 'worker-lease/revoked' } }),
        });
        await renewer.renewNow();
        expect(calls).toHaveLength(1);

        renewer.startRunning();
        renewer.noteActivity();
        await vi.advanceTimersByTimeAsync(180_000);
        expect(calls).toHaveLength(1);
        renewer.dispose();
    });
});
