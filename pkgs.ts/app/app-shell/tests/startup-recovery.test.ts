// startup-recovery.test.ts —— 启动失败恢复循环（u59）：出错 → 收尾 → 可重试。
import { describe, expect, it } from 'vitest';

import { runWithStartupRecovery } from '../src/shell';

describe('runWithStartupRecovery', () => {
    it('一次成功 → ok，不调 onError / cleanup', async () => {
        const calls: string[] = [];
        const out = await runWithStartupRecovery({
            run: async (attempt) => {
                calls.push(`run:${String(attempt)}`);
            },
            cleanup: () => {
                calls.push('cleanup');
            },
            onError: () => 'quit',
        });
        expect(out).toEqual({ ok: true, attempts: 1 });
        expect(calls).toEqual(['run:1']);
    });

    it('失败 → cleanup → onError=retry → 第二次成功', async () => {
        const calls: string[] = [];
        const out = await runWithStartupRecovery({
            run: async (attempt) => {
                calls.push(`run:${String(attempt)}`);
                if (attempt === 1) throw new Error('第一次失败');
            },
            cleanup: (attempt) => {
                calls.push(`cleanup:${String(attempt)}`);
            },
            onError: (info) => {
                calls.push(`error:${String(info.attempt)}:${info.message}`);
                return 'retry';
            },
        });
        expect(out.ok).toBe(true);
        expect(out.attempts).toBe(2);
        expect(calls).toEqual(['run:1', 'cleanup:1', 'error:1:第一次失败', 'run:2']);
    });

    it('onError=quit → 停（不再跑）', async () => {
        let runs = 0;
        const out = await runWithStartupRecovery({
            run: async () => {
                runs += 1;
                throw new Error('boom');
            },
            onError: () => 'quit',
        });
        expect(runs).toBe(1);
        expect(out.ok).toBe(false);
        expect(out.error?.message).toBe('boom');
        expect(out.decision).toBe('quit');
    });

    it('没给 onError（旧行为）→ 直接失败返回', async () => {
        const out = await runWithStartupRecovery({
            run: async () => {
                throw new Error('旧行为');
            },
        });
        expect(out.ok).toBe(false);
        expect(out.error?.message).toBe('旧行为');
    });

    it('onError 自己抛错 / 一直 retry 到上限 → 收口（不死循环）', async () => {
        let runs = 0;
        const out = await runWithStartupRecovery({
            run: async () => {
                runs += 1;
                throw new Error('e');
            },
            onError: () => 'retry',
            maxAttempts: 3,
        });
        expect(runs).toBe(3);
        expect(out.ok).toBe(false);
        expect(out.attempts).toBe(3);

        const thrown = await runWithStartupRecovery({
            run: async () => {
                throw new Error('x');
            },
            onError: () => {
                throw new Error('回调炸了');
            },
        });
        expect(thrown.ok).toBe(false);
        expect(thrown.decision).toBe('quit');
    });
});
