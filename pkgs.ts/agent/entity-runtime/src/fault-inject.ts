// fault-inject.ts —— **主动造**极端条件（EPIPE / 首包长尾 / 流中断），只在 lab 里开。
//
// 为什么需要它：这两类故障是「低频高损」，靠真实流量撞 —— 2026-11-29 那次 120s 首包长尾，
// 修完之后再没复现过，等于「改完了无法证明改对了」。业界的答案是把故障做成**可注入**的
// （Chaos Engineering：toxiproxy 的 latency / reset_peer、Envoy 的 HTTPFaultInjection、
// AWS FIS…），我们形态是单机 Electron，进程内包一层 fetch 就能拿到同样的能力，
// 不值得为此装一个代理进程。
//
// 为什么挂在 fetch 这一层：它是**唯一**同时能控制三件事的位置 —— 请求何时算发出、
// 响应头何时到、响应体流到第几块断。ai-sdk 的 `streamText` 之上都看不到这三段。
//
// 安全边界：**只在显式给了 `DIY2_FAULT` 时生效**；生产启动时若还带着它，`describeFault()`
// 会返回一句醒目的话，由装配层打日志（见 `providers.ts` 的告警）。默认值是「什么都不做」。

/** 一次注入的剧本；`undefined` = 不注入 */
export type FaultSpec =
    /** 请求体写完之前就抛 `EPIPE`（复现 `Cannot connect to API: write EPIPE`） */
    | { kind: 'epipe' }
    /** 拖这么久才给响应头（复现 96.5s / 120.3s 的首包长尾）；单位毫秒 */
    | { kind: 'headers-delay'; ms: number }
    /** 响应体吐到第 N 块时断连（复现「流到一半没了」） */
    | { kind: 'mid-stream-reset'; afterChunks: number };

const SPEC = /^(epipe|headers-delay|mid-stream-reset)(?:[=@](.+))?$/;

/**
 * 解析 `DIY2_FAULT` 的取值。认不出来就当没配（**不抛**：注入是排障工具，配错了不该把应用弄挂，
 * 但装配层会把原值打出来，所以看得见）。
 *
 * 形状：
 *   · `epipe`
 *   · `headers-delay=120s` / `headers-delay=120000`（带 `s` / `ms` 后缀都收）
 *   · `mid-stream-reset@5`（吐够 5 块后断）
 */
export function parseFaultSpec(raw: string | undefined): FaultSpec | undefined {
    const text = (raw ?? '').trim();
    if (text === '') return undefined;
    const m = SPEC.exec(text);
    if (m === null) return undefined;
    const [, kind, arg] = m;
    if (kind === 'epipe') return { kind: 'epipe' };
    if (arg === undefined) return undefined;
    if (kind === 'headers-delay') {
        const ms = parseDuration(arg);
        return ms === undefined ? undefined : { kind: 'headers-delay', ms };
    }
    const n = Number(arg);
    return Number.isFinite(n) && n >= 1 ? { kind: 'mid-stream-reset', afterChunks: Math.floor(n) } : undefined;
}

/** `120s` / `1.5s` / `250ms` / `120000` → 毫秒 */
function parseDuration(text: string): number | undefined {
    const m = /^(\d+(?:\.\d+)?)(ms|s)?$/i.exec(text.trim());
    if (m === null) return undefined;
    const value = Number(m[1]);
    if (!Number.isFinite(value) || value < 0) return undefined;
    return m[2]?.toLowerCase() === 's' ? Math.round(value * 1000) : Math.round(value);
}

/** 给日志/界面用的一句话（没配就是 undefined） */
export function describeFault(spec: FaultSpec | undefined): string | undefined {
    if (spec === undefined) return undefined;
    switch (spec.kind) {
        case 'epipe':
            return '故障注入：每次模型请求都抛 EPIPE（请求没送达）';
        case 'headers-delay':
            return `故障注入：响应头延迟 ${String(spec.ms)}ms（造首包长尾）`;
        case 'mid-stream-reset':
            return `故障注入：响应体吐 ${String(spec.afterChunks)} 块后断连（造流中断）`;
    }
}

/**
 * 把剧本包在 fetch 外面。`spec` 为空时**原样返回**（零开销、零行为差异）。
 *
 * 注入点刻意选在「`fetchImpl` 被调用的那一刻」：`epipe` 在**读请求体之前**抛，等价于
 * 「TCP 连接已被对端关掉、我们写不进去」；`headers-delay` 延迟的是 `await fetchImpl` 的返回，
 * 所以 `request → headers` 的静默被真的拉长，看门狗与进度档位都会按真实时序反应。
 */
export function wrapFetchWithFaults(
    fetchImpl: typeof globalThis.fetch,
    spec: FaultSpec | undefined,
): typeof globalThis.fetch {
    if (spec === undefined) return fetchImpl;
    return async (input, init) => {
        if (spec.kind === 'epipe') {
            const error = new Error('write EPIPE');
            (error as { code?: string }).code = 'EPIPE';
            throw error;
        }
        if (spec.kind === 'headers-delay') {
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, spec.ms);
                (timer as { unref?: () => void }).unref?.();
            });
        }
        const res = await fetchImpl(input, init);
        if (spec.kind !== 'mid-stream-reset' || res.body === null) return res;
        // 前 N 块原样放行，之后抛错 —— 消费者看到的就是「流到一半断了」
        let seen = 0;
        const reader = res.body.getReader();
        const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
                const { value, done } = await reader.read();
                if (done) {
                    controller.close();
                    return;
                }
                seen += 1;
                if (seen > spec.afterChunks) {
                    controller.error(new Error('ECONNRESET（故障注入：流被掐断）'));
                    return;
                }
                controller.enqueue(value);
            },
            cancel(reason) {
                return reader.cancel(reason);
            },
        });
        return new Response(body, {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
        });
    };
}
