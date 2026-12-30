import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    clearWatchCache,
    clearWatchRegistry,
    watchedPaths,
    watchedTargets,
    watchedValue,
    watchPaths,
} from '../src/watch-cache';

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

describe('watchPaths：软链跟随与删除后停止', () => {
    it('软链根目录：watch 的是 realpath，改真实目录会触发', async () => {
        const base = tmp();
        const real = join(base, 'real');
        mkdirSync(real, { recursive: true });
        const root = join(base, 'root');
        mkdirSync(join(root, 'skills'), { recursive: true });
        const link = join(root, 'skills', 'demo');
        symlinkSync(real, link);

        let hits = 0;
        const handle = watchPaths([join(root, 'skills')], () => (hits += 1), { recursive: true });
        expect(handle.watching).toBe(true);
        // 注册表除了逻辑根之外，还包含软链真实目标（realpath）
        expect(watchedTargets()).toContain(realpathSync(real));
        expect(watchedTargets()).toContain(realpathSync(join(root, 'skills')));

        // macOS FSEvents 初始化偶有延迟：轮询期间重复写几次，不因首写丢了事件而假红
        const deadline = Date.now() + 4000;
        let n = 0;
        while (hits === 0 && Date.now() < deadline) {
            n += 1;
            writeFileSync(join(real, 'SKILL.md'), `---\nname: demo\ndescription: 改目标 ${n}\n---\n`);
            await sleep(50);
        }
        expect(hits).toBeGreaterThanOrEqual(1);
        handle.close();
    });

    it('软链本身是 watch 目标：watch 它指向的真实目录', async () => {
        const base = tmp();
        const real = join(base, 'real');
        mkdirSync(real, { recursive: true });
        const link = join(base, 'link');
        symlinkSync(real, link);

        let hits = 0;
        const handle = watchPaths([link], () => (hits += 1), { recursive: true });
        expect(handle.watching).toBe(true);
        expect(watchedTargets()).toContain(realpathSync(real));

        writeFileSync(join(real, 'a.md'), '1');
        const deadline = Date.now() + 2000;
        while (hits === 0 && Date.now() < deadline) await sleep(20);
        expect(hits).toBeGreaterThanOrEqual(1);
        handle.close();
    });

    it('删除软链：停掉旧目标的 watch，且不再对旧目标的变化触发', async () => {
        const base = tmp();
        const real = join(base, 'real');
        mkdirSync(real, { recursive: true });
        const root = join(base, 'root');
        mkdirSync(root, { recursive: true });
        const link = join(root, 'link');
        symlinkSync(real, link);

        let hits = 0;
        const handle = watchPaths([root], () => (hits += 1), { recursive: true });
        expect(handle.watching).toBe(true);
        expect(watchedTargets()).toContain(realpathSync(real));
        // 等软链父目录 watcher 生效（建立是同步的，无需等待）
        unlinkSync(link);
        await sleep(150);
        expect(hits).toBeGreaterThanOrEqual(1);
        // 旧目标已不再被 watch
        expect(watchedTargets()).not.toContain(realpathSync(real));
        const after = hits;
        writeFileSync(join(real, 'a.md'), 'after-unlink');
        await sleep(200);
        expect(hits).toBe(after);
        handle.close();
    });

    it('软链改指向：旧的停掉，新的挂上', async () => {
        const base = tmp();
        const realA = join(base, 'a');
        const realB = join(base, 'b');
        mkdirSync(realA, { recursive: true });
        mkdirSync(realB, { recursive: true });
        const root = join(base, 'root');
        mkdirSync(root, { recursive: true });
        const link = join(root, 'link');
        symlinkSync(realA, link);

        let hits = 0;
        const handle = watchPaths([root], () => (hits += 1), { recursive: true });
        expect(watchedTargets()).toContain(realpathSync(realA));
        expect(watchedTargets()).not.toContain(realpathSync(realB));

        unlinkSync(link);
        symlinkSync(realB, link);
        const deadline = Date.now() + 2000;
        while (!watchedTargets().includes(realpathSync(realB)) && Date.now() < deadline) await sleep(20);
        expect(watchedTargets()).toContain(realpathSync(realB));
        expect(watchedTargets()).not.toContain(realpathSync(realA));

        const before = hits;
        writeFileSync(join(realB, 'x.md'), 'new target');
        const deadline2 = Date.now() + 2000;
        while (hits === before && Date.now() < deadline2) await sleep(20);
        expect(hits).toBeGreaterThan(before);
        const settled = hits;
        writeFileSync(join(realA, 'x.md'), 'old target');
        await sleep(200);
        expect(hits).toBe(settled);
        handle.close();
    });

    it('非递归（AGENTS.md 链）：目录里的 AGENTS.md 是软链 → 改真实文件也触发；删软链后停掉旧目标', async () => {
        const base = tmp();
        const real = join(base, 'real-agents.md');
        writeFileSync(real, 'v1');
        const root = join(base, 'root');
        mkdirSync(root, { recursive: true });
        const link = join(root, 'AGENTS.md');
        symlinkSync(real, link);

        let hits = 0;
        const handle = watchPaths([root], () => (hits += 1), { recursive: false });
        expect(handle.watching).toBe(true);
        expect(watchedTargets()).toContain(realpathSync(real));

        writeFileSync(real, 'v2');
        const deadline = Date.now() + 2000;
        while (hits === 0 && Date.now() < deadline) await sleep(20);
        expect(hits).toBeGreaterThanOrEqual(1);

        unlinkSync(link);
        await sleep(150);
        expect(watchedTargets()).not.toContain(realpathSync(real));
        const after = hits;
        writeFileSync(real, 'v3');
        await sleep(200);
        expect(hits).toBe(after);
        handle.close();
    });

    it('软链根目录被删除：不再 watch 旧目标，且已挂的 watcher 被关掉', async () => {
        const base = tmp();
        const real = join(base, 'real');
        mkdirSync(real, { recursive: true });
        const root = join(base, 'root');
        mkdirSync(root, { recursive: true });
        const link = join(root, 'link');
        symlinkSync(real, link);

        const handle = watchPaths([link], () => {}, { recursive: true });
        expect(watchedTargets()).toContain(realpathSync(real));
        unlinkSync(link);
        // 目标被删后下一次事件同步时会关掉旧 watcher；这里直接等注册表同步
        await sleep(150);
        // 逻辑根仍被订阅，但真实目标路径已经不存在 → 不再挂旧 realpath
        // （真实目标目录仍然存在，若尚未收到同步事件时可能短暂残留，所以轮询等它掉）
        const deadline = Date.now() + 2000;
        while (watchedTargets().includes(realpathSync(real)) && Date.now() < deadline) await sleep(20);
        expect(watchedTargets()).not.toContain(realpathSync(real));
        handle.close();
        expect(watchedTargets()).not.toContain(realpathSync(real));
    });
});
