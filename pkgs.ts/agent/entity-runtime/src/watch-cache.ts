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
// 软链（2026-12-30 用户裁）：文件树发现会跟随软链（skills 的 `~/.agents/skills/foo -> dev/skills/foo`、
// AGENTS.md 的 `~/AGENTS.md -> ...`），而 `fs.watch` 只盯 inode / 目录本身，不会跟进去。
// 所以这里在建立 watch 时把路径（以及 watch 根下递归扫到的软链）**先 realpath 再 watch**，
// 并额外 watch 软链所在父目录以感知软链的创建 / 删除 / 改指向：
//   · 软链目标里的改动 → 真实路径上的 watch 收到事件；
//   · 软链被删 / 改指向 → 父目录 watch 收到事件，重算时把旧目标的 watcher 关掉（不再 watch），
//     若是新指向则挂到新目标上，并通知订阅者。
//
// 注意：
//   · watcher `unref()` —— 不能因为缓存把进程钉住；
//   · 事件后 20ms 去抖（一次写入会连发多个事件）；
//   · 重算失败保留旧值（provider 的读盘抖动不该让一整轮发不出去）；
//   · key 由调用方拼全（含 cwd / 根目录），同 key 共享一份缓存与订阅；
//   · 返回的函数**每次查缓存表**（不是捕获 entry）—— `clearWatchCache` 之后能重新建立。

import { lstatSync, readdirSync, realpathSync, statSync, watch, type Dirent, type FSWatcher } from 'node:fs';
import { dirname, join, parse, relative, resolve, sep } from 'node:path';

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
    /** 订阅时的逻辑路径（已 resolve，未解软链；watchedPaths 展示它） */
    readonly path: string;
    readonly recursive: boolean;
    readonly listeners: Set<() => void>;
    /** 真实目标（realpath）→ watcher */
    readonly watchers: Map<string, FSWatcher>;
    /** 软链所在父目录（非递归）→ watcher，用来感知软链删除 / 改指向 */
    readonly linkWatchers: Map<string, FSWatcher>;
    timer?: NodeJS.Timeout;
    closed: boolean;
}

/** key = `r:` / `f:` 前缀区分 recursive + 解析后的绝对路径 */
const registry = new Map<string, RegistryEntry>();

function registryKeyOf(path: string, recursive: boolean): string {
    return `${recursive ? 'r' : 'f'}:${resolve(path)}`;
}

/** 解析软链后的真实路径；不存在 / 断链 → undefined */
function realPathOf(path: string): string | undefined {
    try {
        return realpathSync(path);
    } catch {
        return undefined;
    }
}

/** 路径本身（逐段祖先）经过的软链所在父目录 —— 用来感知软链被删除 / 改指向 */
function symlinkParentsOf(path: string): string[] {
    const abs = resolve(path);
    const root = parse(abs).root;
    const out = new Set<string>();
    let cur = root;
    for (const segment of relative(root, abs).split(sep)) {
        if (segment === '' || segment === '.') continue;
        cur = join(cur, segment);
        try {
            if (!lstatSync(cur).isSymbolicLink()) continue;
        } catch {
            break;
        }
        const parent = dirname(cur);
        // 根目录下的系统软链（如 macOS 的 /var → /private/var）不必 watch /
        if (parent !== cur && parent !== root) out.add(parent);
    }
    return [...out];
}

const MAX_SCAN_ENTRIES = 2000;

/**
 * 在真实目录树里找软链，把它们的 realpath 也加进 watch 目标。
 * 只收软链本身，不把普通文件的整棵大目录塞进注册表；软链目标按同一 recursive 语义继续扫。
 */
function scanLinks(
    root: string,
    recursive: boolean,
    targets: Map<string, boolean>,
    visited: Set<string>,
    budget: { count: number },
): void {
    const real = realPathOf(root);
    if (real === undefined || visited.has(real)) return;
    visited.add(real);
    let entries: Dirent[];
    try {
        entries = readdirSync(real, { withFileTypes: true });
    } catch {
        return;
    }
    for (const entry of entries) {
        if (budget.count >= MAX_SCAN_ENTRIES) return;
        budget.count += 1;
        const full = join(real, entry.name);
        if (entry.isSymbolicLink()) {
            const target = realPathOf(full);
            if (target === undefined) continue; // 断链：没有可 watch 的目标
            targets.set(target, recursive);
            if (recursive) scanLinks(target, true, targets, visited, budget);
            continue;
        }
        if (!recursive || !entry.isDirectory()) continue;
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        scanLinks(full, true, targets, visited, budget);
    }
}

interface DesiredWatches {
    /** 真实目标路径 → 是否 recursive（实际是否递归还会按目标是否为目录再判） */
    readonly targets: Map<string, boolean>;
    /** 要额外 watch 的软链父目录 */
    readonly linkDirs: Set<string>;
}

function desiredOf(path: string, recursive: boolean): DesiredWatches {
    const targets = new Map<string, boolean>();
    const linkDirs = new Set<string>();
    const real = realPathOf(path);
    if (real === undefined) return { targets, linkDirs };
    targets.set(real, recursive);
    for (const dir of symlinkParentsOf(path)) linkDirs.add(dir);
    scanLinks(real, recursive, targets, new Set(), { count: 0 });
    return { targets, linkDirs };
}

function notifyEntry(entry: RegistryEntry): void {
    if (entry.timer !== undefined || entry.closed) return;
    entry.timer = setTimeout(() => {
        entry.timer = undefined;
        if (entry.closed) return;
        // 事件可能是软链被建 / 删 / 改指向：先同步监听目标（旧的关掉、新的挂上），再通知重算
        syncEntry(entry);
        // 拷贝一份再通知：回调里退订不会影响本次遍历
        for (const callback of [...entry.listeners]) {
            try {
                callback();
            } catch {
                /* 一个订阅者失败不影响其他 */
            }
        }
    }, 20);
    entry.timer.unref?.();
}

function attachTarget(entry: RegistryEntry, target: string, recursive: boolean): void {
    if (entry.watchers.has(target)) return;
    let isDirectory = false;
    try {
        isDirectory = statSync(target).isDirectory();
    } catch {
        return;
    }
    try {
        // 文件不能 recursive（平台差异大）；目录按订阅的 recursive 语义
        const watcher = watch(target, { recursive: isDirectory && recursive }, () => notifyEntry(entry));
        watcher.on('error', () => notifyEntry(entry));
        watcher.unref?.();
        entry.watchers.set(target, watcher);
    } catch {
        /* 路径不存在 / 平台不支持：这一路不 watch */
    }
}

function attachLinkDir(entry: RegistryEntry, dir: string): void {
    if (entry.linkWatchers.has(dir)) return;
    try {
        const watcher = watch(dir, { recursive: false }, () => notifyEntry(entry));
        watcher.on('error', () => notifyEntry(entry));
        watcher.unref?.();
        entry.linkWatchers.set(dir, watcher);
    } catch {
        /* 目录不存在 / 平台不支持：这一路不 watch */
    }
}

function syncEntry(entry: RegistryEntry): void {
    if (entry.closed) return;
    const desired = desiredOf(entry.path, entry.recursive);
    for (const [target, recursive] of desired.targets) {
        attachTarget(entry, target, recursive);
    }
    // 软链被删 / 改指向：旧目标的 watcher 关掉，不再 watch
    for (const [target, watcher] of [...entry.watchers]) {
        if (desired.targets.has(target)) continue;
        watcher.close();
        entry.watchers.delete(target);
    }
    const wantedLinkDirs = new Set<string>();
    for (const dir of desired.linkDirs) {
        // 父目录本身已经被递归 / 非递归 target watch 覆盖时不重复挂
        const realDir = realPathOf(dir);
        if (realDir !== undefined && desired.targets.has(realDir)) continue;
        wantedLinkDirs.add(dir);
        attachLinkDir(entry, dir);
    }
    for (const [dir, watcher] of [...entry.linkWatchers]) {
        if (wantedLinkDirs.has(dir)) continue;
        watcher.close();
        entry.linkWatchers.delete(dir);
    }
}

/**
 * 订阅一组目录的变化（共享注册表）。
 *
 * 同一个目录（解析后的绝对路径）+ 同一 recursive 只挂一个 `fs.watch`：
 * 多个订阅者共用同一个事件源，各自收到 20ms 去抖后的回调。
 * 路径会先解软链（realpath）再 watch，并跟随 watch 根下的软链接目；
 * 软链被删除 / 改指向时自动停掉旧目标上的 watch。
 * 路径不存在 / 平台不支持时这一路静默跳过（不抛错）。
 */
export function watchPaths(paths: readonly string[], onChange: () => void, opts: WatchPathsOptions = {}): WatchHandle {
    const recursive = opts.recursive ?? true;
    const attached: string[] = [];
    for (const path of paths) {
        const key = registryKeyOf(path, recursive);
        let entry = registry.get(key);
        if (entry === undefined) {
            const created: RegistryEntry = {
                path: resolve(path),
                recursive,
                listeners: new Set(),
                watchers: new Map(),
                linkWatchers: new Map(),
                closed: false,
            };
            syncEntry(created);
            if (created.watchers.size === 0) {
                created.closed = true;
                for (const watcher of created.watchers.values()) watcher.close();
                for (const watcher of created.linkWatchers.values()) watcher.close();
                continue;
            }
            registry.set(key, created);
            entry = created;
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
            entry.closed = true;
            if (entry.timer !== undefined) clearTimeout(entry.timer);
            for (const watcher of entry.watchers.values()) watcher.close();
            for (const watcher of entry.linkWatchers.values()) watcher.close();
            registry.delete(key);
        }
    };
    return { watching: attached.length > 0, close };
}

/** 测试 / 诊断：当前注册表里挂着 watcher 的目录（已解析的绝对路径） */
export function watchedPaths(): string[] {
    return [...registry.keys()].map((key) => key.slice(2));
}

/** 测试 / 诊断：实际挂了 fs.watch 的真实目标（realpath；含软链目标） */
export function watchedTargets(): string[] {
    const out: string[] = [];
    for (const entry of registry.values()) {
        out.push(...entry.watchers.keys());
        for (const dir of entry.linkWatchers.keys()) out.push(`link:${dir}`);
    }
    return [...new Set(out)].sort();
}

/** 测试 / 诊断：关掉注册表里全部共享 watcher（连同定时器） */
export function clearWatchRegistry(): void {
    for (const entry of registry.values()) {
        entry.closed = true;
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        for (const watcher of entry.watchers.values()) watcher.close();
        for (const watcher of entry.linkWatchers.values()) watcher.close();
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
