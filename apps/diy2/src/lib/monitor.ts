// monitor.ts —— 前端（RUM）侧的崩溃 / 未捕获异常 / 卡顿上报（u58）。
//
// 为什么放前端：这次事故里「慢」是服务端指标讲出来的，但**用户手里的界面挂了、白了、
// 点了没反应**，服务端一个字都不知道 —— 那些只发生在 renderer 里。
//
// 后端选谁：Sentry 协议（DSN 一填就能用），默认接本机自建的老老实实的小服务（Bugsink），
// **没配 DSN 就完全不启用** —— 不初始化、不注册全局钩子、不产生任何额外请求。
//
// 三件东西各管一段：
//   · 崩溃与未捕获异常：`window.onerror` / `unhandledrejection`（Sentry 默认集成负责）
//   · 卡顿（"未响应"的 web 版）：Long Task Observer，>1s 的主线程长任务单独成一条事件
//   · 手动上报 / 面包屑：`reportError()` / `breadcrumb()`，给业务代码主动用
//
// 性能：**不开 tracing**（tracesSampleRate: 0）。性能事务对这类 Error Tracker 是负担，
// 而我们要的「慢」服务端 `/api/health` 已经在说。

import * as Sentry from '@sentry/react';

/** 服务端 `/api/info` 里带过来的监控配置（没配 DSN 时是 null） */
export interface MonitorConfig {
    readonly dsn: string;
    readonly environment: string;
    readonly release: string;
}

/** 长任务阈值（毫秒）：主线程被占这么久，用户已经能感觉到"卡住" */
export const LONG_TASK_MS = 1000;

/** 从 `/api/info` 的回包里取监控配置；没配 / 形状不对 → undefined（= 不启用） */
export function monitorConfigOf(info: unknown): MonitorConfig | undefined {
    if (typeof info !== 'object' || info === null) return undefined;
    const monitor = (info as { monitor?: unknown }).monitor;
    if (typeof monitor !== 'object' || monitor === null) return undefined;
    const { dsn, environment, release } = monitor as Record<string, unknown>;
    if (typeof dsn !== 'string' || dsn.trim() === '') return undefined;
    return {
        dsn: dsn.trim(),
        environment: typeof environment === 'string' ? environment : 'unknown',
        release: typeof release === 'string' ? release : 'unknown',
    };
}

/**
 * 这次漂移该不该报：够长 + 距上次报告够久。
 *
 * 抽成纯函数是因为**判据容易写错而不会报错**：2026-12-11 就踩过「判据用 performance.now、
 * 节流记 Date.now」，页面头 10 秒内的卡顿全被静默吞掉 —— 那种 bug 只能靠测钉住。
 */
export function shouldReportHang(driftMs: number, sinceLastReportMs: number): boolean {
    return driftMs >= LONG_TASK_MS && sinceLastReportMs >= LONG_TASK_GAP_MS;
}

/** 长任务 → 一条可读的事件描述（判据集中在这里，便于测） */
export function longTaskMessage(ms: number): string {
    return `UI 卡顿 ${(ms / 1000).toFixed(1)}s（主线程被占）`;
}

let enabled = false;
/**
 * 卡顿上报的节流：同一波卡顿不刷屏（Bugsink 会按消息聚合，但每条仍占一次事件）。
 *
 * ⚠️ 时钟必须与判据同一个：这里全程用 `performance.now()`。
 * 2026-12-11 踩过 —— 判据用 performance.now、节流记 Date.now，于是页面头 10 秒内
 * 值永远「小于 10 秒」而被静默吞掉（真机上表现为「卡了但一条都没报」）。
 */
let lastLongTaskAt = Number.NEGATIVE_INFINITY;
const LONG_TASK_GAP_MS = 10_000;

/** 初始化；返回是否真的启用了 */
export function initMonitor(config: MonitorConfig | undefined): boolean {
    if (config === undefined || enabled) return false;
    try {
        Sentry.init({
            dsn: config.dsn,
            environment: config.environment,
            release: config.release,
            // 只做错误与事件，不做性能事务（见文件头）
            tracesSampleRate: 0,
            // 默认集成已经覆盖 console / DOM / fetch 面包屑与未捕获异常，
            // 外加面包屑里的 URL —— 这些正是复现「点了什么之后挂的」需要的
            sendDefaultPii: false,
        });
        enabled = true;
        startLongTaskWatch();
        // dev 下把两个入口挂到 window：手工验证与排障要能直接打（生产构建被摇掉）
        if (import.meta.env.DEV) {
            (globalThis as unknown as Record<string, unknown>)['__diyMonitor'] = { reportError, breadcrumb };
        }
        return true;
    } catch {
        // 监控自身故障绝不能影响业务启动
        return false;
    }
}

/** 主动上报一个错误（给 catch 块用）；没启用时是空操作 */
export function reportError(error: unknown, context?: Record<string, unknown>): void {
    if (!enabled) return;
    try {
        Sentry.captureException(error, context === undefined ? undefined : { extra: context });
    } catch {
        // 同上：上报失败不影响业务
    }
}

/** 手动加一条面包屑（比 extra 轻，按时间线排） */
export function breadcrumb(message: string, data?: Record<string, unknown>): void {
    if (!enabled) return;
    try {
        Sentry.addBreadcrumb({ category: 'app', message, level: 'info', ...(data === undefined ? {} : { data }) });
    } catch {
        // 同上
    }
}

/** 心跳间隔：够密（发现 1s 级卡顿）又够稀（不自己变成负担） */
const TICK_MS = 500;

/**
 * 卡顿（"未响应"的 web 版）观察：**量定时器的漂移**。
 *
 * 为什么不用 PerformanceObserver('longtask')：本地实测（Chrome + playwright，headful 与
 * headless 都试过）在页面里跑 1.6s 死循环，`longtask` 一条都不发 —— 判据不可依赖。
 * 定时器漂移是同一件事的另一面：主线程被占时，本该 500ms 后的回调会被推迟同样久，
 * 推迟量就是卡顿量。这和服务端 `loop-lag.ts` 用的是同一个手法（那边量的是 Node 的循环）。
 */
function startLongTaskWatch(): void {
    if (typeof setInterval === 'undefined') return;
    let last = performance.now();
    // 切回前台时把基准重算：后台期间定时器被浏览器节流（可到 1 分钟一次），
    // 那段"漂移"是浏览器省电，不是界面卡住 —— 真机上一离开标签页就会刷一堆假卡顿。
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            last = performance.now();
        });
    }
    setInterval(() => {
        const now = performance.now();
        // 后台标签页不测：量出来的是节流，不是卡顿
        if (typeof document !== 'undefined' && document.hidden) {
            last = now;
            return;
        }
        const drift = now - last - TICK_MS;
        last = now;
        if (import.meta.env.DEV) {
            const hook = (globalThis as unknown as Record<string, unknown>)['__diyMonitor'] as Record<string, unknown> | undefined;
            if (hook !== undefined) hook['lastDrift'] = Math.round(drift);
        }
        if (!shouldReportHang(drift, now - lastLongTaskAt)) return;
        lastLongTaskAt = now;
        try {
            Sentry.captureMessage(longTaskMessage(drift), {
                level: 'warning',
                extra: { durationMs: Math.round(drift) },
            });
        } catch {
            // 上报失败不影响业务
        }
    }, TICK_MS);
}

/** 测试用：重置模块级状态 */
export function resetMonitorForTest(): void {
    enabled = false;
    lastLongTaskAt = Number.NEGATIVE_INFINITY;
}
