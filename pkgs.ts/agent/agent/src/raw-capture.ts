// raw-capture.ts —— 在最底层 fetch 上旁路一份**原始请求体**（u49）。
//
// 为什么在这儿：`onRequest` 钩子交出来的是「三段原料」（system / messages / tools），
// 不是上游收到的那串字节 —— 真正的 body 只有 fetch 这一层看得见
// （provider 把 ai-sdk 组好的请求交出去的那一刻）。
//
// 纪律：
//   · 只读 `init.body`（字符串），不发第二遍请求、不改请求；
//   · 回调里出任何错都吞掉（观测是旁路，不许把模型调用带崩）；
//   · `seq` 是「本轮第几次发出 HTTP 请求」—— 重试也算一次，与 span 的 request 序号同序。

/** 一次原始请求（给人看 / 给 raw 日志落盘） */
export interface RawRequestCapture {
    /** 毫秒时间戳 */
    readonly at: number;
    readonly turnId: string;
    /** 本轮第几次请求（1 起） */
    readonly seq: number;
    readonly url: string;
    readonly method: string;
    /** **原始请求体文本**（上游真正收到的那串字节） */
    readonly body: string;
}

export type RawRequestSink = (capture: RawRequestCapture) => void;

/**
 * 造一个 fetch 装饰器：在调用真 fetch 之前把 body 交给 `check`；**`check` 抛错就等于不发送**。
 *
 * 与 `withRawCapture` 的分工：那个是旁路（错照样发、错只吞），这个是**发前预检**（抛了就阻断）。
 * 所以要包在 raw capture 的**外层**：阻断时连 raw 日志也不写（那份 body 没发出去）。
 *
 * @param base 已有的装饰器：保持它在里层，语义不变
 */
export function withPreSendCheck(
    base: ((next: typeof globalThis.fetch) => typeof globalThis.fetch) | undefined,
    check: (input: { url: string; method: string; body: string }) => void,
): (next: typeof globalThis.fetch) => typeof globalThis.fetch {
    return (next) => {
        const inner = base === undefined ? next : base(next);
        return async (input, init) => {
            const body = init?.body;
            if (typeof body === 'string') {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                // 不 try：check 抛出的错就是「不发送」的承诺
                check({ url, method: init?.method ?? 'POST', body });
            }
            return inner(input, init);
        };
    };
}

/**
 * 造一个 fetch 装饰器：在调用真 fetch 之前把 body 交给 `sink`。
 *
 * @param base 已有的装饰器（dev 的故障注入）：保持它在里层，语义不变
 */
export function withRawCapture(
    base: ((next: typeof globalThis.fetch) => typeof globalThis.fetch) | undefined,
    capture: (input: { url: string; method: string; body: string }) => void,
): (next: typeof globalThis.fetch) => typeof globalThis.fetch {
    return (next) => {
        const inner = base === undefined ? next : base(next);
        return async (input, init) => {
            try {
                const body = init?.body;
                // 只要字符串：流式 body 读一遍会消耗它（那就等于改写了请求）
                if (typeof body === 'string') {
                    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                    capture({ url, method: init?.method ?? 'POST', body });
                }
            } catch {
                /* 观测是旁路 */
            }
            return inner(input, init);
        };
    };
}
