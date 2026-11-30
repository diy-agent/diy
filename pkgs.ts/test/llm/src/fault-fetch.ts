// fault-fetch.ts —— 场景的**进程内执行器**：包一层 fetch 就能造 HTTP 级故障。
//
// 为什么要有它（而不是让测试都去起 dev 那个代理）：
//   · 单测要毫秒级、确定性、不占端口、不留进程 —— 起代理会把这三样全破坏；
//   · CI 上更希望「零外部依赖」：一个 fetch 包装就是全部。
// 跨进程那套（真实例 / 手工实验 / 录 case）仍在 dev 仓，**但故障语义只认 `scenario.ts`**，
// 两边不许各写一份（否则「吐 5 块断流」在两边行为不同，回归就白写了）。
//
// 用法（测试里常见形状）：
//     const fault = createFaultFetch(fakeSseFetch, [{ name: '断流', action: { kind: 'mid-stream-reset', afterFrames: 5 } }]);
//     const model = createOpenAICompatible({ baseURL: '…', apiKey: 'x', fetch: fault.fetch })(id);
//     // 之后照常 runAgent(...)，断言重试/收尾

import { ScenarioRunner, type RequestContext, type Scenario } from './scenario.js';

export interface FaultFetchOptions {
    /** 会话路由头的名字（diy2 用 opencode 的那条；缺省不看会话） */
    readonly sessionHeader?: string;
    readonly now?: () => number;
}

export interface FaultFetch {
    /** 交给 provider 的 fetch */
    readonly fetch: typeof globalThis.fetch;
    /** 命中统计与清零（测试 beforeEach / 面板「还剩几次」都用它） */
    readonly runner: ScenarioRunner;
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        (timer as { unref?: () => void }).unref?.();
    });
}

/** 从请求里抖出「路径 / 会话 / 模型」—— 匹配只需要这三个 */
function contextOf(input: RequestInfo | URL, init: RequestInit | undefined, index: number, at: number, sessionHeader: string | undefined): RequestContext {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(input instanceof Request ? input.headers : (init?.headers ?? undefined));
    const session = sessionHeader === undefined ? undefined : (headers.get(sessionHeader) ?? undefined);
    let model: string | undefined;
    const body = init?.body;
    if (typeof body === 'string') {
        try {
            const parsed = JSON.parse(body) as { model?: unknown };
            if (typeof parsed.model === 'string') model = parsed.model;
        } catch {
            /* 不是 JSON 就不管 */
        }
    }
    return { url, index, at, ...(session === undefined ? {} : { session }), ...(model === undefined ? {} : { model }) };
}

/** EPIPE 的样子：`isTransportFailure()` 认的是错误链上的 `code` 与文案 */
function epipeError(): Error {
    const error = new Error('write EPIPE');
    (error as { code?: string }).code = 'EPIPE';
    return error;
}

/**
 * 造一个「会按场景坏掉」的 fetch。
 *
 * `fetchImpl` 是**真上游那一层**（测试里通常是返回合成 SSE 的假 fetch）——
 * 我们只在它外面加故障，不改变它自己的行为。
 */
export function createFaultFetch(
    fetchImpl: typeof globalThis.fetch,
    scenarios: readonly Scenario[],
    options: FaultFetchOptions = {},
): FaultFetch {
    const runner = new ScenarioRunner(scenarios, options.now);
    let index = 0;

    const wrapped = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const at = (options.now ?? Date.now)();
        const action = runner.next(contextOf(input, init, index, at, options.sessionHeader));
        index += 1;
        if (action === undefined) return fetchImpl(input, init);

        if (action.kind === 'epipe') throw epipeError();

        if (action.kind === 'status') {
            return new Response(JSON.stringify({ error: { message: `chaos: 注入 HTTP ${String(action.status)}`, type: 'chaos_injected' } }), {
                status: action.status,
                headers: { 'content-type': 'application/json' },
            });
        }

        if (action.kind === 'empty') {
            return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
        }

        if (action.kind === 'headers-delay') await delay(action.ms);

        const upstream = await fetchImpl(input, init);
        if (upstream.body === null) return upstream;
        if (action.kind !== 'mid-stream-reset' && action.kind !== 'slow-chunks') return upstream;

        // 流内故障：按 **SSE 帧**（空行分隔）计数，不按 TCP 块 —— 上游几个小写会被合成一次读，
        // 按块数计会让「吐 5 块」变成「吐 1 块」。这条坑在 dev 仓的代理上实测踩过。
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let pending = '';
        let frames = 0;
        const body = new ReadableStream<Uint8Array>({
            async pull(controller) {
                const encoder = new TextEncoder();
                // 先看缓冲里有没有完整帧；没有就去上游再读
                for (;;) {
                    const cut = pending.indexOf('\n\n');
                    if (cut !== -1) {
                        const frame = pending.slice(0, cut + 2);
                        pending = pending.slice(cut + 2);
                        frames += 1;
                        if (action.kind === 'mid-stream-reset' && frames > action.afterFrames) {
                            controller.error(new Error('ECONNRESET（chaos 注入：流被掐断）'));
                            return;
                        }
                        if (action.kind === 'slow-chunks') await delay(action.betweenMs);
                        controller.enqueue(encoder.encode(frame));
                        return;
                    }
                    const { value, done } = await reader.read();
                    if (done) {
                        if (pending !== '') {
                            controller.enqueue(encoder.encode(pending));
                            pending = '';
                            return;
                        }
                        controller.close();
                        return;
                    }
                    if (value !== undefined) pending += decoder.decode(value, { stream: true });
                }
            },
            cancel(reason) {
                return reader.cancel(reason);
            },
        });
        return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
    };

    return { fetch: wrapped as typeof globalThis.fetch, runner };
}
