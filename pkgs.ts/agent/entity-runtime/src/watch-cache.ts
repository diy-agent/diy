// watch-cache.ts —— 上下文 provider 的**缓存归属** + **共享目录 watch 注册表**。
//
// 为什么在 provider 这一侧（用户 2026-11-20）：「runtime 不知道何时该缓存、缓存多久」——
// 只有 provider 知道自己读的是哪个文件树、哪些事件会让值失效。所以每个 provider 自己包一层：
// 第一次算完挂 `fs.watch`，事件到了重算；没有可 watch 的路径就**不缓存**（安全退化）。
//
// 共享注册表（2026-12-30 Work #280）：同一个目录可能被多个功能同时监听
// （上下文链 / skills / docs，以及宿主的技能 UI 广播）—— 一律走 `watchPaths()`，
// 按 `(resolve(dir), recursive)` 去重，一个目录只挂一个 `FSWatcher`，
// 第一个订阅者来时建、最后一个退订时关。
//
// 注意：
//   · watcher `unref()` —— 不能因为缓存把进程钉住；
//   · 事件后 20ms 去抖（一次写入会连发多个事件）；
//   · 重算失败保留旧值（provider 的读盘抖动不该让一整轮发不出去）；
//   · key 由调用方拼全（含 cwd / 根目录），同 key 共享一份缓存与订阅；
//   · 返回的函数**每次查缓存表**（不是捕获 entry）—— `clearWatchCache` 之后能重新建立。

import { watch, type FSWatcher } from 'node:fs';
import { resolve } from 'node:path';

// ── 共享目录 watch 注册表 ────────────────────────────────────────────────

/** `watchPaths` 的选项 */
export interface WatchPathsOptions {
    /** 目录是否递归 watch（默认 true；chain 只需要一层） */
    readonly recursive?: boolean;
}

/** 一次 `watchPaths()` 订阅的句柄 */
export interface WatchHandle {
    /** 是否至少有一个路径真的挂上了 watcher（false = 安全退化，调用方不应依赖事件） */
    readonly watching: boolean;
    /** 退订（幂等）；最后一个订阅者退订时关闭底层 watcher */
    close: () => void;
}

interface RegistryEntry {
    readonly watcher: FSWatcher;
    readonly listeners: Set<() => void>;
    timer?: NodeJS.Timeout;
}

/** key = `r:` / `f:` 前缀区分 recursive + 解析后的绝对路径 */
const registry = new Map<string, RegistryEntry>();

function registryKeyOf(path: string, recursive: boolean): string {
    return `${recursive ? 'r' : 'f'}:${resolve(path)}`;
}

/**
 * 订阅一组目录的变化（共享注册表）。
 *
 * 同一个目录（解析后的绝对路径）+ 同一 recursive 只挂一个 `fs.watch`：
 * 多个订阅者共用同一个事件源，各自收到 20ms 去抖后的回调。
 * 路径不存在 / 平台不支持时这一路静默跳过（不抛错）。
 */
export function watchPaths(
    paths: readonly string[],
    onChange: () => void,
    opts: WatchPathsOptions = {},
): WatchHandle {
    const recursive = opts.recursive ?? true;
    const attached: string[] = [];
    for (const path of paths) {
        const key = registryKeyOf(path, recursive);
        let entry = registry.get(key);
        if (entry === undefined) {
            try {
                const watcher = watch(path, { recursive }, () => {
                    const current = registry.get(key);
                    if (current === undefined || current.timer !== undefined) return;
                    current.timer = setTimeout(() => {
                        current.timer = undefined;
                        // 拷贝一份再通知：回调里退订不会影响本次遍历
                        for (const callback of [...current.listeners]) {
                            try {
                                callback();
                            } catch {
                                /* 一个订阅者失败不影响其他 */
                            }
                        }
                    }, 20);
                    current.timer.unref?.();
                });
                watcher.unref?.();
                entry = { watcher, listeners: new Set() };
                registry.set(key, entry);
            } catch {
                /* 路径不存在 / 平台不支持：这一路不 watch */
                continue;
            }
        }
        entry.listeners.add(onChange);
        attached.push(key);
    }
    let closed = false;
    const close = (): void => {
        if (closed) return;
        closed = true;
        for (const key of attached) {
            const entry = registry.get(key);
            if (entry === undefined) continue;
            entry.listeners.delete(onChange);
            if (entry.listeners.size > 0) continue;
            if (entry.timer !== undefined) clearTimeout(entry.timer);
            entry.watcher.close();
            registry.delete(key);
        }
    };
    return { watching: attached.length > 0, close };
}

/** 测试 / 诊断：当前注册表里挂着 watcher 的目录（已解析的绝对路径） */
export function watchedPaths(): string[] {
    return [...registry.keys()].map((key) => key.slice(2));
}

/** 测试 / 诊断：关掉注册表里全部共享 watcher（连同定时器） */
export function clearWatchRegistry(): void {
    for (const entry of registry.values()) {
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        entry.watcher.close();
    }
    registry.clear();
}

// ── provider 值缓存 ─────────────────────────────────────────────────────

interface Entry {
    value: unknown;
    handle: WatchHandle;
}

const cache = new Map<string, Entry>();

export interface WatchedValueOptions {
    /** 目录是否递归 watch（默认 true；chain 只需要一层） */
    readonly recursive?: boolean;
}

/** 建立缓存 + 订阅；一个 watcher 都挂不上 ⇒ null（调用方不缓存） */
function createEntry<T>(paths: readonly string[], compute: () => T, opts: WatchedValueOptions): Entry | null {
    const holder: Entry = { value: undefined, handle: { watching: false, close: () => {} } };
    const handle = watchPaths(
        paths,
        () => {
            try {
                holder.value = compute();
            } catch {
                /* 重算失败保留旧值 */
            }
        },
        { recursive: opts.recursive ?? true },
    );
    if (!handle.watching) {
        handle.close();
        return null;
    }
    holder.handle = handle;
    holder.value = compute();
    return holder;
}

/** 返回一个取值函数：命中缓存直接给；watch 到变化后重算 */
export function watchedValue<T>(
    key: string,
    paths: readonly string[],
    compute: () => T,
    opts: WatchedValueOptions = {},
): () => T {
    return () => {
        let entry = cache.get(key);
        if (entry === undefined) {
            const created = createEntry(paths, compute, opts);
            if (created === null) return compute();
            cache.set(key, created);
            entry = created;
        }
        return entry.value as T;
    };
}

/** 只丢 key 以这个前缀开头的那些（挂载根变了 → 旧 watcher 得换到新根上） */
export function dropWatchCache(prefix: string): void {
    for (const [key, entry] of [...cache.entries()]) {
        if (!key.startsWith(prefix)) continue;
        entry.handle.close();
        cache.delete(key);
    }
}

/** 测试 / 诊断：退订并清空全部 provider 缓存 */
export function clearWatchCache(): void {
    for (const entry of cache.values()) entry.handle.close();
    cache.clear();
}
