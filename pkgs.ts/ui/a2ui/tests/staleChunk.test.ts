// staleChunk.test.ts —— 懒加载 chunk 失效自愈（staleChunk.ts）单测
import { describe, expect, it } from 'vitest';

import {
    installStaleChunkGuard,
    isStaleChunkError,
    reloadForStaleChunk,
    STALE_CHUNK_COOLDOWN_MS,
    STALE_CHUNK_RELOAD_KEY,
    type ChunkReloadStorage,
    type StaleChunkGuardTarget,
} from '../src/staleChunk';

function memoryStorage(initial: Record<string, string> = {}): ChunkReloadStorage {
    const map = new Map(Object.entries(initial));
    return {
        getItem: (k) => map.get(k) ?? null,
        setItem: (k, v) => void map.set(k, v),
    };
}

function fakeTarget(): StaleChunkGuardTarget & {
    dispatch: (type: string, event?: Record<string, unknown>) => void;
    listeners: Set<string>;
} {
    const listeners = new Map<string, Set<(event: Event) => void>>();
    return {
        listeners: new Set<string>(),
        addEventListener(type, listener) {
            if (!listeners.has(type)) listeners.set(type, new Set());
            listeners.get(type)!.add(listener);
            this.listeners.add(type);
        },
        removeEventListener(type, listener) {
            listeners.get(type)?.delete(listener);
            if ((listeners.get(type)?.size ?? 0) === 0) this.listeners.delete(type);
        },
        dispatch(type, event = {}) {
            for (const listener of listeners.get(type) ?? []) listener(event as Event);
        },
    };
}

describe('isStaleChunkError', () => {
    it('认出各浏览器的动态 import 失败文案', () => {
        expect(
            isStaleChunkError(
                new Error(
                    'Failed to fetch dynamically imported module: http://127.0.0.1:5192/assets/mermaid.core-B_A0oka-.js',
                ),
            ),
        ).toBe(true);
        expect(isStaleChunkError(new Error('error loading dynamically imported module'))).toBe(true);
        expect(isStaleChunkError(new Error('Importing a module script failed.'))).toBe(true);
        expect(isStaleChunkError(new Error('Loading chunk 42 failed.'))).toBe(true);
        expect(isStaleChunkError('failed to fetch dynamically imported module: x')).toBe(true);
    });

    it('别的错误不算', () => {
        expect(isStaleChunkError(new Error('Syntax error in graph'))).toBe(false);
        expect(isStaleChunkError(new Error('Failed to fetch'))).toBe(false);
        expect(isStaleChunkError(undefined)).toBe(false);
        expect(isStaleChunkError({ message: 'failed to fetch dynamically imported module' })).toBe(false);
    });
});

describe('reloadForStaleChunk', () => {
    it('首次触发刷新并记下时刻', () => {
        const storage = memoryStorage();
        let reloads = 0;
        const ok = reloadForStaleChunk({
            now: () => 1_000,
            reload: () => reloads++,
            storage,
        });
        expect(ok).toBe(true);
        expect(reloads).toBe(1);
        expect(storage.getItem(STALE_CHUNK_RELOAD_KEY)).toBe('1000');
    });

    it('冷却期内不再刷新（防循环），过了冷却才再刷一次', () => {
        const storage = memoryStorage({ [STALE_CHUNK_RELOAD_KEY]: '1000' });
        let reloads = 0;
        const reload = () => reloads++;

        expect(reloadForStaleChunk({ now: () => 1000 + STALE_CHUNK_COOLDOWN_MS - 1, reload, storage })).toBe(false);
        expect(reloads).toBe(0);

        expect(reloadForStaleChunk({ now: () => 1000 + STALE_CHUNK_COOLDOWN_MS, reload, storage })).toBe(true);
        expect(reloads).toBe(1);
        expect(storage.getItem(STALE_CHUNK_RELOAD_KEY)).toBe(String(1000 + STALE_CHUNK_COOLDOWN_MS));
    });

    it('storage 不可用 / 读写抛错时不刷新（没法防循环 → 宁可报错）', () => {
        let reloads = 0;
        const reload = () => reloads++;
        expect(reloadForStaleChunk({ now: () => 1, reload, storage: null })).toBe(false);

        const throwing: ChunkReloadStorage = {
            getItem: () => {
                throw new Error('SecurityError');
            },
            setItem: () => {
                throw new Error('SecurityError');
            },
        };
        expect(reloadForStaleChunk({ now: () => 1, reload, storage: throwing })).toBe(false);
        expect(reloads).toBe(0);
    });
});

describe('installStaleChunkGuard', () => {
    it('vite:preloadError → 刷新一次并 preventDefault', () => {
        const target = fakeTarget();
        let reloads = 0;
        const uninstall = installStaleChunkGuard(target, () => {
            reloads++;
            return true;
        });
        let prevented = false;
        target.dispatch('vite:preloadError', { preventDefault: () => (prevented = true) });
        expect(reloads).toBe(1);
        expect(prevented).toBe(true);

        // 冷却中（tryReload false）不拦、不刷
        const blocked = installStaleChunkGuard(fakeTarget(), () => false);
        blocked();
        uninstall();
    });

    it('unhandledrejection 只认 chunk 失效的 reason', () => {
        const target = fakeTarget();
        let reloads = 0;
        const uninstall = installStaleChunkGuard(target, () => {
            reloads++;
            return true;
        });
        target.dispatch('unhandledrejection', { reason: new Error('boom') });
        expect(reloads).toBe(0);
        target.dispatch('unhandledrejection', {
            reason: new Error('Failed to fetch dynamically imported module: http://x/assets/a.js'),
        });
        expect(reloads).toBe(1);
        uninstall();
    });

    it('卸载后摘掉监听', () => {
        const target = fakeTarget();
        let reloads = 0;
        const uninstall = installStaleChunkGuard(target, () => {
            reloads++;
            return true;
        });
        expect(target.listeners.size).toBe(2);
        uninstall();
        expect(target.listeners.size).toBe(0);
        target.dispatch('vite:preloadError');
        expect(reloads).toBe(0);
    });

    it('无 window（SSR）时是空操作', () => {
        const uninstall = installStaleChunkGuard(undefined, () => true);
        expect(() => uninstall()).not.toThrow();
    });
});
