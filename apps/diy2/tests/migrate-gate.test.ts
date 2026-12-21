// migrate-gate.test.ts —— 入口闸门轮询：重启后有待跑迁移，已开着的页面不刷新也能进迁移屏。

import { afterEach, describe, expect, it, vi } from 'vitest';

import { GATE_POLL_MS, gateModeOf, probeGateMode, watchGateMode } from '../src/lib/migrate-gate';

describe('入口闸门（migrate-gate）', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('回包判定：只认 migrate / ready，其余 = null（不改现状）', () => {
        expect(gateModeOf({ mode: 'migrate' })).toBe('migrate');
        expect(gateModeOf({ mode: 'ready' })).toBe('ready');
        expect(gateModeOf({ mode: 'switching' })).toBeNull();
        expect(gateModeOf({})).toBeNull();
        expect(gateModeOf(null)).toBeNull();
    });

    it('probeGateMode：非 2xx / 网络错都记 null（服务端重启期间保持现状）', async () => {
        const ok = vi.fn(async () => new Response(JSON.stringify({ mode: 'migrate' }), { status: 200 }));
        await expect(probeGateMode(ok as unknown as typeof fetch)).resolves.toBe('migrate');
        expect(ok).toHaveBeenCalledWith('/api/migrate/state', expect.objectContaining({ cache: 'no-store' }));

        const bad = vi.fn(async () => new Response('no', { status: 502 }));
        await expect(probeGateMode(bad as unknown as typeof fetch)).resolves.toBeNull();

        const down = vi.fn(async () => {
            throw new Error('ECONNREFUSED');
        });
        await expect(probeGateMode(down as unknown as typeof fetch)).resolves.toBeNull();
    });

    it('轮询：null 忽略、migrate / ready 逐次回调；停表后不再探', async () => {
        vi.useFakeTimers();
        const modes: Array<'migrate' | 'ready' | null> = [null, 'migrate', 'ready'];
        let calls = 0;
        const probe = async (): Promise<'migrate' | 'ready' | null> => {
            const value = modes[Math.min(calls, modes.length - 1)] ?? null;
            calls += 1;
            return value;
        };
        const seen: string[] = [];
        const stop = watchGateMode((mode) => seen.push(mode), { pollMs: 1000, probe });

        await vi.advanceTimersByTimeAsync(1000); // null → 不回调（服务端重启中）
        expect(seen).toEqual([]);
        await vi.advanceTimersByTimeAsync(1000); // migrate（有待跑迁移 → 切迁移屏）
        expect(seen).toEqual(['migrate']);
        await vi.advanceTimersByTimeAsync(1000); // ready（迁完换成真 app）
        expect(seen).toEqual(['migrate', 'ready']);

        stop();
        const callsAtStop = calls;
        await vi.advanceTimersByTimeAsync(5000);
        expect(calls).toBe(callsAtStop); // 停表后不再发探针
    });

    it('缺省间隔是 GATE_POLL_MS；上一拍未返回时不叠第二个在途请求', async () => {
        vi.useFakeTimers();
        let release: (() => void) | undefined;
        const probe = vi.fn(
            () =>
                new Promise<'migrate' | null>((resolve) => {
                    release = () => resolve('migrate');
                }),
        );
        const seen: string[] = [];
        const stop = watchGateMode((mode) => seen.push(mode), { pollMs: GATE_POLL_MS, probe });

        await vi.advanceTimersByTimeAsync(GATE_POLL_MS);
        expect(probe).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(GATE_POLL_MS); // 第一拍还在途：不叠
        expect(probe).toHaveBeenCalledTimes(1);

        release?.();
        await vi.advanceTimersByTimeAsync(0);
        expect(seen).toEqual(['migrate']);
        stop();
    });
});
