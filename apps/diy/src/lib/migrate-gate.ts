// migrate-gate.ts —— 入口闸门（迁移态 / 真 app）的探测与轮询。
//
// 为什么需要它（2026-12-20）：Root 以前只在挂载时问一次 `/api/migrate/state`。服务端重启后
// 若库里有待跑迁移（装配成「迁移态」app），已经开着的页面（WorkbenchApp 已挂）不会自己变，
// 必须手动刷新才进得了迁移页；反过来迁移跑完换成真 app 之后也靠页面自己发现。
// 所以这里给一份轻量轮询：每 `GATE_POLL_MS` 探一次，切回标签页 / 窗口聚焦时立刻补一次；
// 拿不到（后端重启中）就保持现状，不报错（返回 null）。

export type GateMode = 'loading' | 'migrate' | 'ready';
export type GateProbeMode = 'migrate' | 'ready';

/** 轮询间隔：够快（人切回页面很快进迁移屏）又够轻（本机几十 KB 内的小 JSON） */
export const GATE_POLL_MS = 2000;
/** 单次探活的超时：服务端卡住时不要让首屏永远停在「加载中」 */
export const GATE_PROBE_TIMEOUT_MS = 5000;

/** 判定 `/api/migrate/state` 的回包：只认两种 mode，别的（缺字段 / 乱形状）一律 null = 不改现状 */
export function gateModeOf(body: unknown): GateProbeMode | null {
    if (typeof body !== 'object' || body === null) return null;
    const mode = (body as { mode?: unknown }).mode;
    if (mode === 'migrate') return 'migrate';
    if (mode === 'ready') return 'ready';
    return null;
}

/**
 * 拉一次闸门状态。网络错 / 非 2xx / 解析失败都返回 null（服务端换成真 app 或重启期间是常态，
 * 不当作错误；调用方据此保持当前屏）。
 */
export async function probeGateMode(fetchImpl: typeof fetch): Promise<GateProbeMode | null> {
    try {
        const response = await fetchImpl('/api/migrate/state', {
            headers: { accept: 'application/json' },
            cache: 'no-store',
            signal: AbortSignal.timeout(GATE_PROBE_TIMEOUT_MS),
        });
        if (!response.ok) return null;
        return gateModeOf(await response.json());
    } catch {
        return null;
    }
}

export interface WatchGateOptions {
    /** 轮询间隔（毫秒）；必填（调用方传 GATE_POLL_MS） */
    pollMs: number;
    /** 测试注入：探一次状态；缺省 probeGateMode */
    probe?: () => Promise<GateProbeMode | null>;
}

/**
 * 监视闸门切换：定时探 + 页面回到前台（visibilitychange / focus / online）时立即补一次。
 * 每次拿到合法结论就回调 `onChange`（与当前相同也回调，由调用方去重 —— 它才知道 React 状态）。
 * 返回停表函数（卸载时调；不调会一直轮询）。
 */
export function watchGateMode(onChange: (mode: GateProbeMode) => void, options: WatchGateOptions): () => void {
    const pollMs = options.pollMs;
    const probe = options.probe ?? (() => probeGateMode(fetch));
    let stopped = false;
    let inFlight = false;
    const tick = async (): Promise<void> => {
        if (stopped || inFlight) return;
        // 后台标签页不必轮询（浏览器本身也会节流定时器；切回前台由下面的事件立即补一次）
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        inFlight = true;
        try {
            const mode = await probe();
            if (!stopped && mode !== null) onChange(mode);
        } finally {
            inFlight = false;
        }
    };
    const timer = setInterval(() => void tick(), pollMs);
    const kick = (): void => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        void tick();
    };
    const listeners: Array<() => void> = [];
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', kick);
        listeners.push(() => document.removeEventListener('visibilitychange', kick));
    }
    if (typeof window !== 'undefined') {
        window.addEventListener('focus', kick);
        window.addEventListener('online', kick);
        listeners.push(() => window.removeEventListener('focus', kick));
        listeners.push(() => window.removeEventListener('online', kick));
    }
    return () => {
        stopped = true;
        clearInterval(timer);
        for (const off of listeners) off();
    };
}
