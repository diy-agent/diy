// llm-timing.ts —— 给每一次模型请求记**四个真实时刻**：请求发出 → 响应头 → 首块 → 末块。
//
// 为什么要有它：现在排障只能看「停摆 120s 被杀」这种结论，看不到「静默到底有多长、发生在哪一段」。
// 2026-11-29 那次首包 96.5s / 120.3s 的长尾，就是靠仓库外面手搓 curl 探针才量出来的 ——
// 产品自己不知道，于是「修完是否有效」也没法证明。
//
// 为什么挂在 fetch 这一层：它是唯一同时看得见「发出去了 / 收到头了 / 第一块到了 / 最后一块到了」的位置。
// ai-sdk 的 `streamText` 之上，前三段已经混成一个「等结果」了。
//
// 代价与纪律：
//   · **不改请求、不读响应内容**（只数长度），所以不会像 `res.clone().text()` 那样把流拖到结束；
//   · 消费方（ai-sdk）照常拿同一个流：我们只是插了一层 reader，不缓存。

/** 一次请求的四个时刻（相对时刻都是毫秒，`at` 是绝对时间戳） */
export interface LlmTiming {
    /** 请求发出的绝对时刻（ms） */
    readonly at: number;
    /** 请求发出 → 收到响应头 */
    readonly headersMs: number;
    /** 请求发出 → 第一个数据块（没收到就是 undefined） */
    readonly firstChunkMs?: number;
    /** 请求发出 → 流结束（成功 / 出错 / 被取消都算结束） */
    readonly totalMs: number;
    /** 响应体字节数（我们数出来的，不是上游声明的） */
    readonly bytes: number;
    /** 结局：正常读完 / 上游或传输出错 / 下游取消 */
    readonly outcome: 'ok' | 'error' | 'cancelled';
    /** HTTP 状态（拿到头才有） */
    readonly status?: number;
    /** 失败时的错误码（`EPIPE` / `ECONNRESET` / `UND_ERR_*` …） */
    readonly code?: string;
    /** 打的是哪个地址（只留 host + path，query 丢掉） */
    readonly url: string;
    /**
     * 响应体的**开头一截**（≤ `CAPTURE_BYTES`，只给失败留档用）。
     *
     * 为什么要有：回放「流到一半断」「首包之后吐了什么」必须要有原始帧；而产品的 traffic
     * 只记请求体与 ttfb，**响应字节从来没留过**（2026-11-29 实测）。留一截就够定位，不必整条存。
     */
    readonly head?: string;
}

export type TimingSink = (timing: LlmTiming) => void;

/** 响应体留档上限（字节）：只留开头，够看清「吐了什么、断在哪」 */
export const CAPTURE_BYTES = 16 * 1024;

/** 把 URL 压成 `host/path`（query 里可能有 key，别记） */
function safeUrl(input: string): string {
    try {
        const url = new URL(input);
        return `${url.host}${url.pathname}`;
    } catch {
        return input.slice(0, 120);
    }
}

function errorCodeOf(error: unknown): string | undefined {
    const node = error as { code?: unknown; cause?: { code?: unknown } } | undefined;
    if (typeof node?.code === 'string') return node.code;
    const cause = node?.cause?.code;
    return typeof cause === 'string' ? cause : undefined;
}

/**
 * 包一层 fetch，把四个时刻交给 `sink`。
 *
 * `sink` 永不抛（抛了会把请求带崩）：调用方给的是日志/统计，不是业务逻辑。
 */
export function wrapFetchWithTiming(fetchImpl: typeof globalThis.fetch, sink: TimingSink): typeof globalThis.fetch {
    return async (input, init) => {
        const at = Date.now();
        const url = safeUrl(input instanceof Request ? input.url : String(input));
        let firstChunkAt: number | undefined;

        let res: Response;
        try {
            res = await fetchImpl(input, init);
        } catch (error) {
            safeSink(sink, {
                at,
                headersMs: Date.now() - at,
                totalMs: Date.now() - at,
                bytes: 0,
                outcome: 'error',
                url,
                ...(errorCodeOf(error) === undefined ? {} : { code: errorCodeOf(error)! }),
            });
            throw error;
        }

        const headersMs = Date.now() - at;
        const body = res.body;
        if (body === null) {
            safeSink(sink, {
                at,
                headersMs,
                totalMs: Date.now() - at,
                bytes: 0,
                outcome: 'ok',
                status: res.status,
                url,
            });
            return res;
        }

        let bytes = 0;
        let settled = false;
        /** 开头一截（UTF-8 解码，跨块拼；到上限就停） */
        let head = '';
        const decoder = new TextDecoder();
        const finish = (outcome: LlmTiming['outcome'], code?: string): void => {
            if (settled) return;
            settled = true;
            safeSink(sink, {
                at,
                headersMs,
                ...(firstChunkAt === undefined ? {} : { firstChunkMs: firstChunkAt - at }),
                totalMs: Date.now() - at,
                bytes,
                outcome,
                status: res.status,
                url,
                ...(head === '' ? {} : { head }),
                ...(code === undefined ? {} : { code }),
            });
        };

        const reader = body.getReader();
        const stream = new ReadableStream<Uint8Array>({
            async pull(controller) {
                try {
                    const { value, done } = await reader.read();
                    if (done === true) {
                        finish('ok');
                        controller.close();
                        return;
                    }
                    if (value !== undefined) {
                        if (firstChunkAt === undefined) firstChunkAt = Date.now();
                        bytes += value.byteLength;
                        if (head.length < CAPTURE_BYTES) {
                            head += decoder.decode(value, { stream: true });
                            if (head.length > CAPTURE_BYTES) head = head.slice(0, CAPTURE_BYTES);
                        }
                        controller.enqueue(value);
                    }
                } catch (error) {
                    finish('error', errorCodeOf(error));
                    controller.error(error);
                }
            },
            cancel(reason) {
                finish('cancelled');
                return reader.cancel(reason);
            },
        });
        return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
    };
}

/** sink 出错不能影响请求 —— 观测是旁路，不是主线 */
function safeSink(sink: TimingSink, timing: LlmTiming): void {
    try {
        sink(timing);
    } catch {
        /* 日志/统计失败，请求照常 */
    }
}
