import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { clearWatchCache, clearWatchRegistry, watchedPaths, watchedValue, watchPaths } from '../src/watch-cache';

const dirs: string[] = [];
function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), 'watch-cache-'));
    dirs.push(dir);
    return dir;
}
afterEach(() => {
    clearWatchCache();
    clearWatchRegistry();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

describe('watchedValue：provider 自己的缓存', () => {
    it('同一个 key 只算一次；clear 后重算', async () => {
        const dir = tmp();
        let calls = 0;
        const value = watchedValue(
            `t:${dir}`,
            [dir],
            () => {
                calls += 1;
                return calls;
            },
            { recursive: true },
        );
        expect(value()).toBe(1);
        expect(value()).toBe(1);
        expect(calls).toBe(1);
        clearWatchCache();
        expect(value()).toBe(2);
    });

    it('watch 到文件变化后重算（macOS recursive watch）', async () => {
        const dir = tmp();
        writeFileSync(join(dir, 'a.md'), 'one');
        let calls = 0;
        const value = watchedValue(
            `t2:${dir}`,
            [dir],
            () => {
                calls += 1;
                return calls;
            },
            { recursive: true },
        );
        expect(value()).toBe(1);
        writeFileSync(join(dir, 'a.md'), 'two');
        // 轮询等 fs 事件（macOS 上通常 <100ms）：不写死 sleep，避免高负载并发时假红
        const deadline = Date.now() + 2000;
        while (value() < 2 && Date.now() < deadline) await sleep(20);
        expect(value()).toBeGreaterThanOrEqual(2);
    });

    it('没有可 watch 的路径 ⇒ 不缓存（安全退化）', async () => {
        const missing = join(tmp(), 'nope');
        let calls = 0;
        const value = watchedValue(`t3:${missing}`, [missing], () => {
            calls += 1;
            return calls;
        });
        expect(value()).toBe(1);
        expect(value()).toBe(2);
    });
});

describe('watchPaths：共享目录 watch 注册表', () => {
    it('同一目录多个订阅者只挂一个 watcher；事件都触发；退订一个不影响另一个', async () => {
        const dir = tmp();
        let a = 0;
        let b = 0;
        const first = watchPaths([dir], () => (a += 1));
        const second = watchPaths([dir], () => (b += 1));
        expect(first.watching).toBe(true);
        expect(second.watching).toBe(true);
        // 归一化后的路径只出现一次（多个订阅者共用同一个事件源）
        expect(watchedPaths().filter((path) => path === dir)).toEqual([dir]);

        writeFileSync(join(dir, 'a.md'), 'one');
        const deadline = Date.now() + 2000;
        while ((a === 0 || b === 0) && Date.now() < deadline) await sleep(20);
        expect(a).toBeGreaterThanOrEqual(1);
        expect(b).toBeGreaterThanOrEqual(1);

        first.close();
        // 退订一个：目录仍在注册表里（另一个订阅者还在）
        expect(watchedPaths()).toContain(dir);
        const aAfter = a;
        const bBefore = b;
        writeFileSync(join(dir, 'a.md'), 'two');
        const deadline2 = Date.now() + 2000;
        while (b === bBefore && Date.now() < deadline2) await sleep(20);
        expect(b).toBeGreaterThan(bBefore);
        expect(a).toBe(aAfter);

        second.close();
        // 全部退订后 watcher 关闭，注册表清空
        expect(watchedPaths()).not.toContain(dir);
        // 幂等：再次 close 不报错
        expect(() => second.close()).not.toThrow();
    });

    it('路径不存在 ⇒ watching=false（安全退化，不抛错）', () => {
        const missing = join(tmp(), 'nope');
        const handle = watchPaths([missing], () => {});
        expect(handle.watching).toBe(false);
        expect(watchedPaths()).not.toContain(missing);
        expect(() => handle.close()).not.toThrow();
    });

    it('recursive 不同是两条独立订阅；同一目录不同订阅者共享', () => {
        const dir = tmp();
        const recursive = watchPaths([dir], () => {}, { recursive: true });
        const flat = watchPaths([dir], () => {}, { recursive: false });
        const sameAgain = watchPaths([join(dir, '.')], () => {}, { recursive: true });
        // r:<dir> 与 f:<dir> 各一条；r:<dir> 被两个订阅者共享只算一条
        expect(watchedPaths().filter((path) => path === dir)).toHaveLength(2);
        recursive.close();
        // 另一个 recursive 订阅者还在 → r:<dir> 仍在
        expect(watchedPaths().filter((path) => path === dir)).toHaveLength(2);
        sameAgain.close();
        expect(watchedPaths().filter((path) => path === dir)).toHaveLength(1);
        flat.close();
        expect(watchedPaths().filter((path) => path === dir)).toHaveLength(0);
    });

    it('watchedValue 也走注册表：clearWatchCache 退订后注册表不再残留', () => {
        const dir = tmp();
        const value = watchedValue(`tv:${dir}`, [dir], () => 1);
        expect(value()).toBe(1);
        expect(watchedPaths()).toContain(dir);
        clearWatchCache();
        expect(watchedPaths()).not.toContain(dir);
    });
});
