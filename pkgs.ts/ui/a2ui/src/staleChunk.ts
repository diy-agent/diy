// staleChunk.ts —— 发版 / 重建后旧页面「懒加载 chunk 失效」的自愈。
//
// 症状（2026-12-21 用户报）：聊天里一段 ```mermaid 围栏渲染报
//   Mermaid 渲染失败：Failed to fetch dynamically imported module:
//   http://127.0.0.1:5192/assets/mermaid.core-B_A0oka-.js
//
// 根因：vite 产物按内容 hash 命名（mermaid.core-<hash>.js）。页面一直开着没刷新，服务端
// 换了新 build —— 旧 chunk 从 assets 里消失；旧页面第一次用到某个 lazy import（mermaid /
// shiki / 别的动态 chunk）→ 请求旧文件名 → 服务端静态兜底返回 index.html（200 text/html）
// → 浏览器拒绝当模块执行。不刷新就永远坏着。
//
// 修法：认出这类错误 → 自动刷新一次（index.html 是 no-cache，刷新即拿新入口和新 chunk 名）。
// 冷却：sessionStorage 记上次刷新时刻，COOLDOWN 内不再刷（刷新后仍失败 = 真缺文件 / 网络断，
// 再刷只会刷屏），交调用方显示错误。

export const STALE_CHUNK_COOLDOWN_MS = 30_000;
/** sessionStorage 键：上次因 chunk 失效自动刷新的时刻（毫秒） */
export const STALE_CHUNK_RELOAD_KEY = 'diy2:stale-chunk-reload-at';

// 各浏览器对「动态 import 的 chunk 拿不到」的文案（Chromium / Firefox / Safari）
const ERROR_PATTERNS: readonly RegExp[] = [
    /failed to fetch dynamically imported module/i,
    /error loading dynamically imported module/i,
    /importing a module script failed/i,
    /loading chunk [\w-]+ failed/i,
];

/** 这个错误是不是「懒加载 chunk 拿不到」（发版后旧页面 / 离线时的动态 import 失败） */
export function isStaleChunkError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    return ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

export type ChunkReloadStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface StaleChunkReloadOptions {
    now?: () => number;
    reload?: () => void;
    /** 缺省 window.sessionStorage；null = 不可用 */
    storage?: ChunkReloadStorage | null;
}

function defaultStorage(): ChunkReloadStorage | null {
    try {
        return typeof sessionStorage === 'undefined' ? null : sessionStorage;
    } catch {
        return null; // 沙箱 / 禁 storage 的 iframe
    }
}

/**
 * 为 chunk 失效触发一次刷新。
 * 返回 true = 已经调了 reload（调用方不必再显示错误、别再 setError）；
 * 返回 false = 冷却中（刚刷过仍失败）或 storage 不可用（没法防循环，宁可报错）。
 */
export function reloadForStaleChunk(options: StaleChunkReloadOptions = {}): boolean {
    const now = options.now ?? Date.now;
    const reload = options.reload ?? (() => location.reload());
    const storage = options.storage === undefined ? defaultStorage() : options.storage;
    if (storage === null) return false;
    const at = now();
    try {
        const last = Number(storage.getItem(STALE_CHUNK_RELOAD_KEY) ?? '');
        if (Number.isFinite(last) && last > 0 && at - last < STALE_CHUNK_COOLDOWN_MS) return false;
        storage.setItem(STALE_CHUNK_RELOAD_KEY, String(at));
    } catch {
        return false;
    }
    reload();
    return true;
}

/** installStaleChunkGuard 用到的最小窗口面（测试用假 window） */
export interface StaleChunkGuardTarget {
    addEventListener(type: string, listener: (event: Event) => void): void;
    removeEventListener(type: string, listener: (event: Event) => void): void;
}

/**
 * 全局装配：没被组件接住的懒加载失败（Vite 的 `vite:preloadError` / 未处理的 rejection）
 * 也按同样规则刷新一次。返回卸载函数。
 *
 * 为什么还要全局这层：各处的动态 import 只有 MermaidBlock 自己 catch 了；shiki 等其它
 * 懒加载失败会冒成未处理的 rejection，不装这层就没人认领。
 */
export function installStaleChunkGuard(
    target: StaleChunkGuardTarget | undefined = typeof window === 'undefined' ? undefined : window,
    tryReload: () => boolean = () => reloadForStaleChunk(),
): () => void {
    if (target === undefined) return () => {};
    const onPreloadError = (event: Event): void => {
        // Vite 在动态 import 的预加载失败时派发；preventDefault 防止它再冒成 unhandledrejection
        if (tryReload()) {
            (event as Event & { preventDefault?: () => void }).preventDefault?.();
        }
    };
    const onRejection = (event: Event): void => {
        if (isStaleChunkError((event as PromiseRejectionEvent).reason)) tryReload();
    };
    target.addEventListener('vite:preloadError', onPreloadError);
    target.addEventListener('unhandledrejection', onRejection);
    return () => {
        target.removeEventListener('vite:preloadError', onPreloadError);
        target.removeEventListener('unhandledrejection', onRejection);
    };
}
