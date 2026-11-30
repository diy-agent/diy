// tracing.ts —— 业务侧的调用链埋点（**只用 @opentelemetry/api**，不 import SDK）
//
// 本文件与 `apps/diy2/server/trace.ts` 是一对：
//   · 那边装 provider / exporter（装配层，进程一次）；
//   · 这边只调 `trace.getTracer(...)` 拿接口 —— 没装 provider 时拿到的是 noop，零成本。
//
// 为什么放在 entity-runtime 而不是 diy2：一轮对话的边界（`session.runTurn`）在这里，
// 只有这一层知道「turnId / 哪个 bot / 哪个房间」。放上层只能靠调用方传，传漏了就没 span。
//
// span 命名（`diy2.` 前缀 = 本应用自己的语义层，不冒充 GenAI semconv）：
//   diy2.turn              一轮对话（根 span）         session.runTurn
//   └─ diy2.compact        压缩                         （P2）
//   └─ diy2.step           一步                          （P2，或由 @ai-sdk/otel 产 ai.* 子 span）
//   └─ diy2.tool.<name>    工具执行                      （P2）

import { SpanStatusCode, context, trace, type Span } from '@opentelemetry/api';

/** 取一次 tracer 即可：`getTracer` 返回的是 ProxyTracer，provider 后装也能解析到（实测确认） */
const tracer = trace.getTracer('diy2:runtime');

export interface TurnSpanAttrs {
    turnId: string;
    botId: string;
    /** 房间 id（有就给：同一 trace 里分辨是哪间房；trace 是低基数场景，不像 metrics 怕它） */
    roomId?: string | undefined;
    /** 开跑时生效的模型键 */
    modelKey?: string | undefined;
}

/**
 * 开 `diy2.turn` 的 span（**不**负责结束，也不切换 active context）。
 *
 * 为什么拆开而不是一个 `withTurnSpan` 包住回调：`runTurn` 的收尾顺序被大量用例钉着
 * （`busy()` 什么时候变 false、delivered 什么时候到），多包一层 async 就多一个微任务，
 * 收尾会晚一拍 —— 实测挂了 6 个用例。这里只 startSpan，装配交给调用方的 `context.with`
 * （它不改 promise 身份），end 放进 `runTurnBody` 已有的 finally。
 */
export function startTurnSpan(attrs: TurnSpanAttrs): Span {
    return tracer.startSpan('diy2.turn', { attributes: attributesOf(attrs) });
}

/** 把 span 装成 active context（用 `context.with` 包住 body；不改 promise 身份） */
export function contextWithSpan<T>(span: Span, fn: () => Promise<T>): Promise<T> {
    return context.with(trace.setSpan(context.active(), span), fn);
}

/**
 * 便捷版：开 span → 装 context → 跑 fn → end（**多一层 async 包��**，只在不在意
 * 微任务时序的地方用 —— 测试、一次性任务；`runTurn` 不用它，见 `startTurnSpan` 的说明）。
 */
export async function withTurnSpan<T>(attrs: TurnSpanAttrs, fn: () => Promise<T>): Promise<T> {
    const span = startTurnSpan(attrs);
    try {
        const value = await contextWithSpan(span, fn);
        span.setStatus({ code: SpanStatusCode.OK });
        return value;
    } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({
            code: SpanStatusCode.ERROR,
            message: error instanceof Error ? error.message : String(error),
        });
        throw error;
    } finally {
        span.end();
    }
}

function attributesOf(attrs: TurnSpanAttrs): Record<string, string> {
    const out: Record<string, string> = { 'diy2.turn.id': attrs.turnId, 'diy2.bot.id': attrs.botId };
    if (attrs.roomId !== undefined) out['diy2.room.id'] = attrs.roomId;
    if (attrs.modelKey !== undefined) out['diy2.model.key'] = attrs.modelKey;
    return out;
}

/** 给「不在 turn 里」的独立操作开 span（P2 的 RPC / DB 用；现在只有测试与将来预留） */
export async function withSpan<T>(
    name: string,
    attrs: Record<string, string | number | boolean>,
    fn: () => Promise<T>,
): Promise<T> {
    const span = tracer.startSpan(name, { attributes: attrs });
    try {
        return await contextWithSpan(span, fn);
    } catch (error) {
        span.recordException(error instanceof Error ? error : String(error));
        throw error;
    } finally {
        span.end();
    }
}

/** 当前 active span 的 trace id（日志 / 结果里想带一句「这次的 trace 是哪个」时用） */
export function activeTraceId(): string | undefined {
    const span = trace.getSpan(context.active());
    const id = span?.spanContext().traceId;
    return id === undefined || /^0+$/.test(id) ? undefined : id;
}
