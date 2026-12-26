// global-errors.ts —— 全 app 的全局错误捕获统一入口（2026-12-26 批 6 u13）。
//
// 全 app 只有一处错误边界、一处上报 / 分级 / 限频入口（dom-incidents）：
//   · React 渲染 / 提交期错误 → RootErrorBoundary.componentDidCatch → reportDomIncident
//   · window error / unhandledrejection → 本文件 → reportDomIncident
//   · 懒加载 chunk 失效 → 由 @diy-agent/a2ui 的 staleChunk guard 自动刷新一次，这里不重复上报
//
// 这里**不显示任何 UI、不弹卡**：显不显、显什么统一由 dom-incidents 的 view 决定
// （DomInterferenceNotice 订阅）；兜底错误卡只在 RootErrorBoundary 一处出。

import { isStaleChunkError } from '@diy-agent/a2ui';

import { reportDomIncident } from './dom-incidents';

/** 全局捕获用到的最小窗口面（测试用假 window） */
export interface GlobalErrorTarget {
    addEventListener(type: string, listener: (event: Event) => void): void;
    removeEventListener(type: string, listener: (event: Event) => void): void;
}

/** 把任意 rejection reason 归一成 Error（签名需要 message / stack） */
export function errorFromReason(reason: unknown): Error {
    if (reason instanceof Error) return reason;
    if (typeof reason === 'string') return new Error(reason);
    try {
        return new Error(JSON.stringify(reason) ?? String(reason));
    } catch {
        return new Error(String(reason));
    }
}

/** 从 window error 事件里取出 Error；非脚本错误（资源加载失败等）返回 null */
export function errorFromWindowError(event: Event): Error | null {
    const ev = event as Event & { error?: unknown; message?: unknown };
    if (ev.error instanceof Error) return ev.error;
    if (ev.error !== undefined && ev.error !== null) return errorFromReason(ev.error);
    const message = typeof ev.message === 'string' ? ev.message : '';
    return message === '' ? null : new Error(message);
}

/**
 * 全局装配：window 上没被 React 边界接住的脚本错误 + 未处理的 Promise rejection
 * 一律汇到 reportDomIncident（分级 / 限频 / 遥测），返回卸载函数。
 *
 * 懒加载 chunk 失效交给 staleChunk guard（它会自动刷新一次），这里跳过避免误归因 app_error。
 */
export function installGlobalErrorCapture(
    target: GlobalErrorTarget | undefined = typeof window === 'undefined' ? undefined : window,
): () => void {
    if (target === undefined) return () => {};
    const onError = (event: Event): void => {
        const error = errorFromWindowError(event);
        if (error === null || isStaleChunkError(error)) return;
        reportDomIncident({ error });
    };
    const onRejection = (event: Event): void => {
        const error = errorFromReason((event as PromiseRejectionEvent).reason);
        if (isStaleChunkError(error)) return;
        reportDomIncident({ error });
    };
    target.addEventListener('error', onError);
    target.addEventListener('unhandledrejection', onRejection);
    return () => {
        target.removeEventListener('error', onError);
        target.removeEventListener('unhandledrejection', onRejection);
    };
}
