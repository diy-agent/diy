// rpc-error-log.test.ts —— RPC 失败必须留一行日志（2026-12-10 用户报
// 「输入框弹 database is locked，但没有任何系统错误日志」）。
//
// 判据：
//   E1 同步抛（SQLite 写锁就是这样抛的）⇒ onError 收到方法名与原错误
//   E2 异步 reject ⇒ 同上
//   E3 成功时不调 onError（别把正常路径刷成 error 日志）
//   E4 记日志自己抛 ⇒ 原始错误照旧往上传（不能因为写日志失败改了行为）

import { describe, expect, it } from 'vitest';

import { wrapHandlers } from '../server/metrics-registry';

describe('E1/E2 RPC 失败要能被记到', () => {
    it('E1 同步抛', () => {
        const seen: string[] = [];
        const handlers = wrapHandlers(
            {
                store: {
                    write: () => {
                        throw new Error('database is locked');
                    },
                },
            },
            '',
            { onError: (method) => seen.push(method) },
        );
        expect(() => (handlers as any).store.write()).toThrow('database is locked');
        expect(seen).toEqual(['store.write']);
    });

    it('E2 异步 reject', async () => {
        const seen: string[] = [];
        const handlers = wrapHandlers(
            { store: { write: async () => Promise.reject(new Error('database is locked')) } },
            '',
            { onError: (method) => seen.push(method) },
        );
        await expect((handlers as any).store.write()).rejects.toThrow('database is locked');
        expect(seen).toEqual(['store.write']);
    });

    it('E3 成功不记', () => {
        const seen: string[] = [];
        const handlers = wrapHandlers({ ok: () => 1 }, '', { onError: (m) => seen.push(m) });
        expect((handlers as any).ok()).toBe(1);
        expect(seen).toEqual([]);
    });

    it('E4 记日志失败不改变行为', () => {
        const handlers = wrapHandlers(
            {
                bad: () => {
                    throw new Error('boom');
                },
            },
            '',
            {
                onError: () => {
                    throw new Error('logger broken');
                },
            },
        );
        expect(() => (handlers as any).bad()).toThrow('boom');
    });
});
