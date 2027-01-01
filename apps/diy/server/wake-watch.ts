// wake-watch.ts —— 「长时间离开电脑（睡眠 / 时钟跳变）」的服务端知情（Work #331 u1）。
//
// 借鉴 xx page-visibility（core 知情 + 主动对账）：**驱动力在服务端，不放页面**。
// 页面会被冻结 / 节流，它连自己「睡过去了」都不知道；服务端的定时器虽然也会被冻结，
// 但冻结恢复后同样的回调**会迟到** —— `Date.now()` 与「预期间隔」的差就是睡眠的物证。
//
// 判据只有一条：两次心跳之间的墙钟间隔远超标称间隔（> thresholdMs，且至少 3 倍间隔）。
// 纯函数 `detectWakeGap` 可直测；`createWakeWatch` 只管定时与回调，不含别的判断。

/** 唤醒事件：睡眠 / 时钟跳变后第一次心跳看到的事实 */
export interface WakeGap {
    /** 距上一次心跳过去了多久（毫秒） */
    gapMs: number;
    /** 发现时此刻（epoch ms） */
    at: number;
    /** 上一次心跳的时刻（epoch ms） */
    lastTickAt: number;
}

/**
 * 检测「时间跳变」：两次心跳的真实间隔远超预期 ⇒ 机器睡过 / 进程被冻住过。
 *
 * `thresholdMs` 是下限；同时要求 `gapMs > intervalMs * 3`（心跳本身抖动不该误报）。
 * 返回间隔（ms）；没跳变返回 undefined。
 */
export function detectWakeGap(input: {
    lastTickAt: number;
    now: number;
    intervalMs: number;
    thresholdMs: number;
}): number | undefined {
    const gapMs = input.now - input.lastTickAt;
    const threshold = Math.max(input.thresholdMs, input.intervalMs * 3);
    return gapMs > threshold ? gapMs : undefined;
}

export interface WakeWatchOptions {
    /** 心跳间隔（缺省 15s：跳变检测灵敏度 vs 开销的折中） */
    intervalMs?: number;
    /** 超过多久算睡眠 / 跳变（缺省 60s） */
    thresholdMs?: number;
    now?: () => number;
    setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
    clearTimer?: (timer: ReturnType<typeof setInterval>) => void;
    /** 发现跳变（服务端据此对账 + 提醒） */
    onWake: (gap: WakeGap) => void;
}

export interface WakeWatch {
    start(): void;
    stop(): void;
    /** 立刻检查一次（测试 / 对账用）；返回发现的间隔（没有 = undefined） */
    check(): WakeGap | undefined;
}

export function createWakeWatch(options: WakeWatchOptions): WakeWatch {
    const intervalMs = options.intervalMs ?? 15_000;
    const thresholdMs = options.thresholdMs ?? 60_000;
    const now = options.now ?? Date.now;
    const setTimer = options.setTimer ?? ((fn, ms) => setInterval(fn, ms));
    const clearTimer = options.clearTimer ?? ((timer) => clearInterval(timer));
    let lastTickAt: number | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;

    const tick = (): WakeGap | undefined => {
        const at = now();
        const previous = lastTickAt;
        lastTickAt = at;
        if (previous === undefined) return undefined;
        const gapMs = detectWakeGap({ lastTickAt: previous, now: at, intervalMs, thresholdMs });
        if (gapMs === undefined) return undefined;
        const gap: WakeGap = { gapMs, at, lastTickAt: previous };
        options.onWake(gap);
        return gap;
    };

    return {
        start() {
            if (timer !== undefined) return;
            lastTickAt = now();
            timer = setTimer(() => {
                tick();
            }, intervalMs);
            (timer as { unref?: () => void }).unref?.();
        },
        stop() {
            if (timer === undefined) return;
            clearTimer(timer);
            timer = undefined;
            lastTickAt = undefined;
        },
        check() {
            return tick();
        },
    };
}
