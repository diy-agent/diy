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
//   diy2.turn              一轮对话（根 span）           session.runTurn
//   ├─ diy2.compact        压缩（含轮内自愈压）           session.compact
//   ├─ diy2.step           一步（第 N 步）               agent.ts onStepStart/onStepFinish
//   │  ├─ diy2.llm.request 一次模型请求（四时刻）        onLanguageModelCallStart/End
//   │  └─ diy2.tool.<名>   一次工具执行                  onToolExecutionStart/End
//   └─ （将来）diy2.db.<op> / diy2.rpc.<method>
//
// 父子靠 **active context**（不是手动传 parent）：这些钩子都在 turn 的 span 上下文里跑，
// `startSpan` 自动挂到当前 active span 下。所以**不能**用 `tracer.startSpan` 的第三个
// context 参数绕开 —— 那会让子 span 变成根（实测过：瀑布图里全是平级）。

import { SpanStatusCode, context, trace, type Span } from '@opentelemetry/api';

/** 取一次 tracer 即可：`getTracer` 返回的是 ProxyTracer，provider 后装也能解析到（实测确认） */
const tracer = trace.getTracer('diy2:runtime');

export interface TurnSpanAttrs {
    turnId: string;
    botId: string;
    /** bot 的显示名（`gen_ai.agent.name` 用它：页面上按 agent 分组时看得懂；没给就退回 botId） */
    botName?: string | undefined;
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
    pruneEndedTurnSpans();
    const span = tracer.startSpan('diy2.turn', { attributes: attributesOf(attrs) });
    openTurnSpans.add(span);
    // 记下这一轮的会话身份，供子 span 继承（见 `startChildSpan`）
    identities.set(span, {
        conversation: attrs.roomId ?? attrs.turnId,
        turn: attrs.turnId,
        ...(attrs.roomId === undefined ? {} : { room: attrs.roomId }),
        bot: attrs.botId,
    });
    return span;
}

/**
 * 还没 `end()` 的 turn span（进程退出时要把它们收掉，见 `endOpenTurnSpans`）。
 *
 * 为什么需要（2026-12-12 真机，u81）：`diy2.turn` 只在 `span.end()` 时才交给出口 ——
 * 一次重启（SIGTERM）砍断的轮，turn span 永远不 end ⇒ **整条 turn 行不落盘**，
 * 而它的子 span（每 5s 一批）都在。盘上于是出现「42 条 llm / 0 条 turn」的孤儿轮，
 * 执行视图按轮找 turn span 就找不到（`turnSpanFound` = false）。
 *
 * 有界：正常结束的轮在下一次 `startTurnSpan` 时被摘掉（`isRecording()` 为 false），
 * 所以集合大小 ≈ 同时在跑的轮数 + 1。
 */
const openTurnSpans = new Set<Span>();

function pruneEndedTurnSpans(): void {
    for (const span of openTurnSpans) {
        if (!span.isRecording()) openTurnSpans.delete(span);
    }
}

/**
 * 收掉所有还没结束的 turn span（进程退出路径调，**必须在 trace provider flush 之前**）。
 *
 * 语义要说清：这不是「这一轮正常结束」—— 标 `diy2.turn.interrupted=<reason>` + `partial=true`，
 * 读的人据此知道「这条 turn 是被砍断的，后面的步骤不在盘上」，而不是以为它安然跑完了。
 *
 * @returns 真的收掉了几条（0 = 没有在跑的轮，或都已正常结束）
 */
export function endOpenTurnSpans(reason: string): number {
    let ended = 0;
    for (const span of openTurnSpans) {
        openTurnSpans.delete(span);
        // 已经 end 过的跳过（重复 end 无害，但计数要诚实：这里说的是「救回来几条」）
        if (!span.isRecording()) continue;
        span.setAttribute('diy2.turn.interrupted', reason);
        span.setAttribute('diy2.turn.partial', true);
        span.end();
        ended += 1;
    }
    return ended;
}

/**
 * 每条 span 都该带上的**会话身份**（按 span 对象登记；不作为业务属性再写一遍）。
 *
 * 为什么要传播到**每一条** span（2026-12-09，接 Langfuse 时核出来）：
 *   · Langfuse 的 sessionId 认 `gen_ai.conversation.id`，但要按它过滤 / 聚合时
 *     **该属性必须出现在每一条 span 上**（官方文档明说）；
 *   · 更硬的：Langfuse **默认只保留带 `gen_ai.*` 属性的 span** —— step / compact / rpc
 *     原本一个 gen_ai 属性都没有，于是整层从瀑布图里消失（实测核对出来的）。
 *
 * 为什么用 span 对象当 key：`trace.getSpan(context.active())` 拿到的就是同一个实例，
 * 于是子 span 能从「当前 active 的父」一路继承，不用每个调用点都传 roomId。
 */
interface TurnIdentity {
    /** `gen_ai.conversation.id`：跨多轮的那条线（房间优先，没房间退回 turnId） */
    readonly conversation: string;
    /** 这一轮的 id —— 界面手里有的是它（不是 traceId），要能「按轮筛」 */
    readonly turn: string;
    readonly room?: string;
    readonly bot: string;
}
const identities = new WeakMap<Span, TurnIdentity>();

/** 从父 span（或当前 active）继承身份属性 */
function identityAttrsOf(parent: Span | undefined): Record<string, string> {
    const from = parent ?? trace.getSpan(context.active());
    if (from === undefined) return {};
    const identity = identities.get(from);
    if (identity === undefined) return {};
    return {
        // semconv：会话 id。Langfuse 拿它当 sessionId（归组 / 过滤都要它在每条 span 上）
        'gen_ai.conversation.id': identity.conversation,
        // Langfuse 自己的键：同一条线的两个名字都写上，免得换后端时又要改
        'session.id': identity.conversation,
        'langfuse.session.id': identity.conversation,
        'gen_ai.agent.id': identity.bot,
        // 这一轮的 id 也要传播（2026-12-09）：界面上手里是 turnId，不是 traceId ——
        // 不传的话「按这一轮筛 span」只能先找 turn span 再拿 trace_id 两跳，
        // 而子 span 本身说不出自己属于哪一轮（读的人只能靠时间猜）。
        'diy2.turn.id': identity.turn,
    };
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
    const out: Record<string, string> = {
        // ── GenAI 语义约定（OTel semconv）──────────────────────────────────
        // 这三条是把这一轮认成「一次 agent 调用」的公开契约：
        // `gen_ai.operation.name='invoke_agent'` + 非空 `gen_ai.agent.name` 是判据，
        // 缺了就只是一条普通 span —— Logfire 的 Agents 页、别家的 AI 面板都一样。
        // 只打「谁 / 哪一轮 / 哪个房间」这类元数据，**不打 prompt 正文**（内容默认不出本机）。
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.agent.name': attrs.botName ?? attrs.botId,
        'gen_ai.agent.id': attrs.botId,
        // 会话 id 用**房间**而不是轮次：semconv 里 conversation 是跨多轮的那条线，
        // 把 turnId 放进去会让每轮都变成一个「新会话」（聚合视图就散了）。没房间时退回轮次。
        'gen_ai.conversation.id': attrs.roomId ?? attrs.turnId,
        // ── diy2 自己的语义层 ──
        'diy2.turn.id': attrs.turnId,
        'diy2.bot.id': attrs.botId,
    };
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

/**
 * 子 span 用：开一个挂在该父节点下的 span（不传父 = 挂当前 active span）。
 *
 * 为什么需要显式父：`startSpan` 只认 **active context**，而我们的 span 都用 `startSpan`
 * （不是 `startActiveSpan`）—— 于是 step / llm / tool 会全部平级挂在 turn 下。
 * 要做出 `turn → step → llm/tool` 的层次，就得把父 span 传进 context：
 * `trace.setSpan(context.active(), parent)`，这正是第三个参数。
 */
export function startChildSpan(
    name: string,
    attrs: Record<string, string | number | boolean> = {},
    parent?: Span,
    /** 起点回拨（见 `db-tracing.ts` 的用法）：`[秒, 纳秒]`，缺省 = 现在 */
    startTime?: [number, number],
): Span {
    const ctx = parent === undefined ? context.active() : trace.setSpan(context.active(), parent);
    // 会话身份先铺底，调用方给的 attrs 覆盖它（同名以调用方为准）
    const span = tracer.startSpan(
        name,
        { attributes: { ...identityAttrsOf(parent), ...attrs }, ...(startTime === undefined ? {} : { startTime }) },
        ctx,
    );
    const identity = identities.get(parent ?? (trace.getSpan(ctx) as Span));
    if (identity !== undefined) identities.set(span, identity);
    return span;
}

/**
 * 结束子 span（异常也走这里：记 exception + 置 ERROR，但**不吞**错误）。
 *
 * 与 `span.end()` 的区别只在「要不要记异常」—— 用它就不用每处写 try/finally。
 */
export function endChildSpan(span: Span, error?: unknown): void {
    if (error !== undefined) {
        span.recordException(error instanceof Error ? error : String(error));
        span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.message : String(error) });
    }
    span.end();
}
