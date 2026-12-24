// trace.ts —— diy2 的 OTel 调用链装配（装配层：**只有这里** import trace SDK）
//
// 与 ./log 同一分层：业务包只 `import { trace } from '@opentelemetry/api'`（拿接口），
// 装 provider / exporter / 采样器只在这里。判据可 grep：`pkgs.ts/*/src` 里搜不到 `sdk-trace`。
//
// **默认自包含**：span 直接落 `<home>/log/trace/<日期>.jsonl`（`FileSpanExporter`，
// 与日志同一套按天切 / 大小轮转 / 按天清理）—— 不需要外部 collector、不需要端口、
// 不需要设任何环境变量。清 home 就清干净；`grep <trace_id> log/trace/*.jsonl` 能看到整条链。
//
// 开关（一处裁决，免得三个入口各说一套）：
//   · 缺省 ⇒ 只落本地文件（自包含）
//   · `OTEL_EXPORTER_OTLP_ENDPOINT` 给了 ⇒ **再加一条** OTLP 出口（本地文件照写，不互斥）
//   · `DIY2_TRACES=0` ⇒ 全关（本地压测 / 排查"是不是埋点拖慢的"时用）
//   · `DIY2_TRACES=1` ⇒ 额外把 span 打到终端（只验埋点对不对）
//
// 采样（2026-12-21 用户裁）：**本地全采，抽稀只管外送**
//   · provider 侧 AlwaysOn ⇒ 本地文件 / 内存环一律全量（debug 时不许缺；手动压缩的根 span
//     `diy2.compact` 曾因 10% 抽样整条消失）
//   · 只有外送 OTLP 出口按 trace 抽（`sample-gate.ts`，缺省 10%，`OTEL_TRACES_SAMPLER_ARG` 覆盖）
//
// context manager：**必须**换成 AsyncLocalStorage 版。`@opentelemetry/sdk-trace@3.x` 默认的
// ContextManager 是 `StackContextManager`（只跟同步栈）—— 不换的话 span 在第一个 `await`
// 之后就断了，日志里的 trace_id 会「一半有一半没有」（比完全没有更难查，实测确认）。

import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
    BatchSpanProcessor,
    ConsoleSpanExporter,
    TracerProvider,
    type Sampler,
    type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { FileSpanExporter } from '@diy-agent/log';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { contentCapturePlanOf, endOpenTurnSpans } from '@diy-agent/agent';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { resolveOtlpAuth, signalEndpointOf } from '@diy-agent/diy2-runtime';
import { CONTENT_ATTRIBUTE_KEYS, contentPolicySpanExporter } from '@diy-agent/diy2-runtime';
import { redactingSpanExporter } from '@diy-agent/diy2-runtime';
import { DEFAULT_CAPACITY, DEFAULT_MAX_ATTRS_BYTES, ringSpanProcessor, SpanRing } from './span-ring';
import { sampledSpanExporter } from './sample-gate';

/** 外送出口的缺省抽稀率（10% 够看分布；**只作用于外送**，本地文件出口不抽稀） */
const DEFAULT_EXPORT_SAMPLE_RATE = 0.1;

/** 全采（`decision: 2` = RECORD_AND_SAMPLED）—— provider 侧恒用这个：本地一条不丢 */
const ALWAYS_ON: Sampler = { shouldSample: () => ({ decision: 2 }), toString: () => 'AlwaysOn' };

/** 本地 trace 上限的一句话（启动行里说清「盘上最多占多少」） */
export function traceCapText(env: NodeJS.ProcessEnv = process.env): string {
    const rotate = traceRotateOf(env);
    const mb = Math.round(rotate.maxBytes / 1024 / 1024);
    return `${String(mb)}MB × ${String(rotate.maxFiles + 1)} 份 × ${String(rotate.maxDays)} 天`;
}

/** 正整数（或 0）环境变量；不合法就用缺省（宁可用缺省值，也不要「配置写错就关掉轮转」） */
function sizeEnv(raw: string | undefined, fallback: number): number {
    const text = raw?.trim();
    if (text === undefined || text === '') return fallback;
    const value = Number(text);
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/**
 * 本地 trace 目录的轮转口径（u48）：**总上限 ≈ maxBytes × (maxFiles + 1)**。
 *
 * 为什么做成可调：正文捕获默认开（u47）之后一轮就 ~600KB，缺省的「10MB × 5 份 × 14 天」
 * 在小盘机器上可能偏大、在排障时又可能偏小。0 = 该项不限（`maxBytes = 0` 则完全不按大小滚）。
 */
export function traceRotateOf(env: NodeJS.ProcessEnv = process.env): {
    maxBytes: number;
    maxFiles: number;
    maxDays: number;
} {
    return {
        maxBytes: sizeEnv(env['DIY2_TRACE_MAX_BYTES'], 10 * 1024 * 1024),
        maxFiles: sizeEnv(env['DIY2_TRACE_MAX_FILES'], 5),
        maxDays: sizeEnv(env['DIY2_TRACE_MAX_DAYS'], 14),
    };
}

export interface TracingOptions {
    /** 数据根（只用于 resource 属性，方便在多实例里分辨是谁） */
    home: string;
    /** 入口名（prod / lab / staging…） */
    launch: string;
    /** 运行环境（只当 resource 属性用；**不参与**采样裁决） */
    env: string;
    /** 环境变量快照（测试注入；缺省 process.env） */
    envVars?: NodeJS.ProcessEnv;
}

export interface Tracing {
    /** 装没装（false = 全局仍是 noop；调用方据此决定要不要在启动行里说一句） */
    readonly enabled: boolean;
    /** 本地 trace 目录（人读 / grep 用；启动行里说出来，省得每次找） */
    readonly dir: string | undefined;
    /** 标准 OTLP 出口地址（没开 = undefined）；启动行里说一句，省得人猜「有没有推出去」 */
    readonly otlp: string | undefined;
    /**
     * 内存里最近的 span（u10）；`enabled = false` 时是空实现。
     *
     * 给本机界面 / CLI 直接读：**不经过文件、不经过外部后端**，所以后端没配、连不上、
     * 或者只是「刚发生还没到批处理时间」时，这条路径照样有数据。
     */
    readonly recentSpans: SpanRing;
    /**
     * 收掉所有还没 `end()` 的 turn span（退出路径调，**必须在 `shutdown()` flush 之前**）。
     *
     * 为什么要有（u81，2026-12-12 真机）：`diy2.turn` 只在 `span.end()` 时交给出口，
     * 被重启（SIGTERM）砍断的轮永远不 end ⇒ 整条 turn 行不落盘，而它的子 span 都在
     * （每 5s 一批）。盘上于是出现「42 条 llm / 0 条 turn」的孤儿轮，执行视图按轮找不到它。
     *
     * @returns 真的收掉了几条（>0 = 这些轮是被砍断的，span 上会带 `diy2.turn.interrupted`）
     */
    endOpenSpans(reason: string): number;
    /**
     * 装配自检的结果：`true` = 装配时发的那条 `diy2.probe` 真的进了内存环。
     *
     * 观测管道静默断掉是看不出来的（人只会觉得「那几轮没数据」）—— 启动时说一句，
     * 断了就当场 `log.error`，而不是等人来问（入口用 `logoOf` 自行发声）。
     */
    readonly probeOk: boolean;
    /** 退出前 flush（BatchSpanProcessor 有缓冲） */
    shutdown(): Promise<void>;
}

/** 不装 provider 时的空实现（调用方不用到处判空） */
const DISABLED: Tracing = {
    enabled: false,
    dir: undefined,
    otlp: undefined,
    // 未装配时给一个空 ring（调用方不用到处判空；容量为 1、永远空）
    recentSpans: new SpanRing({ maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES, capacity: 1 }),
    // 没装 provider ⇒ 没有 span 要收尾；自检也不该报警（没埋点不是故障）
    endOpenSpans: () => 0,
    probeOk: true,
    shutdown: () => Promise.resolve(),
};

/**
 * 从环境变量裁决「这次要不要开、怎么开」。
 *
 * 抽成纯函数是为了可测：真装 provider 会写全局单例，一个进程只能来一次。
 */
export function tracingPlanOf(env: NodeJS.ProcessEnv): {
    enabled: boolean;
    /** 本地文件出口（缺省开；只有 `DIY2_TRACES=0` 才关） */
    file: boolean;
    /** OTLP 出口（给了 endpoint 才开） */
    endpoint: string | undefined;
    /** 额外打到终端（`DIY2_TRACES=1`，只验埋点） */
    console: boolean;
    sampleRate: number;
} {
    const off = env['DIY2_TRACES'] === '0';
    const endpoint = signalEndpointOf(env, 'traces');
    // 采样率：显式给了就用（0~1 之外的值当没给 —— 静默夹紧比抛错更适合"观测"这条旁路）
    const raw = env['OTEL_TRACES_SAMPLER_ARG'];
    const parsed = raw === undefined ? Number.NaN : Number.parseFloat(raw);
    const override = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : undefined;
    const sampleRate = override ?? DEFAULT_EXPORT_SAMPLE_RATE;
    return {
        enabled: !off,
        file: !off,
        // 关掉时连 endpoint 也不带出来：调用方拿 plan 说事时不会自相矛盾
        endpoint: !off ? endpoint : undefined,
        console: env['DIY2_TRACES'] === '1',
        sampleRate,
    };
}

// 采样只有一处裁决：provider 侧一律 AlwaysOn（所有 span 都记录、都进本地文件与内存环），
// 抽稀只发生在外送 OTLP 出口前的那道闸（`sample-gate.ts` 的 `sampledSpanExporter`）。
// 以前把比例采样装在 provider 上（`ParentBasedSampler` + 生产 10%），结果非 turn 的根 span
// （`diy2.compact` / `diy2.rpc`）在创建时就被判 NOT_RECORD —— 本地文件也一起没有（真机事故：
// 手动压缩 10 次只留 1 条 span）。2026-12-21 用户裁：本地全存，抽稀只管外送。

/**
 * 装配 trace（进程级，一次）。
 *
 * 返回 `enabled=false` 时**什么都没装**（全局 tracer 仍是 noop）—— 这与日志不同：
 * 日志总要落文件，trace 没接收端就只是白白分配 id。
 */
export function installTracing(opts: TracingOptions): Tracing {
    const env = opts.envVars ?? process.env;
    const plan = tracingPlanOf(env);
    // 外送抽稀率：缺省 10%（`OTEL_TRACES_SAMPLER_ARG` 覆盖）。本地文件出口不抽稀。
    const exportSampleRate = plan.sampleRate;
    if (!plan.enabled) return DISABLED;

    // context manager 必须在任何 span 之前装：AsyncLocalStorage 让 span 跨 await 传播。
    // 重复装会报警（api 包按 major 版本只允许一次），这里只在 enabled 时装，且进程内只调一次。
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

    const resource = resourceFromAttributes({
        'service.name': process.env['OTEL_SERVICE_NAME'] ?? 'diy2',
        'service.version': '0.0.1',
        'service.instance.id': `${hostname()}-${String(process.pid)}`,
        'deployment.environment.name': opts.env,
        'diy2.home': opts.home,
        'diy2.launch': opts.launch,
    });

    const batchOptions = {
        // 队列 2048 / 批 512 / 5s 一推：默认值已够，写出来是为了"改的时候知道在哪改"
        maxQueueSize: 2048,
        maxExportBatchSize: 512,
        scheduledDelayMillis: 5_000,
        exportTimeoutMillis: 30_000,
    } as const;
    // 类型用基类 `SpanProcessor`：内存 outlet 是同步 processor（不是批处理），与 Batch* 并列
    const processors: SpanProcessor[] = [
        // 本地文件出口（自包含）：与日志同一数据根、同一套轮转口径
        new BatchSpanProcessor({
            ...batchOptions,
            // 本地这份的**体积上限**（u48）：正文默认开以后一轮就 ~600KB，
            // 所以要能调、也要能说清上限是多少（见 traceRotateOf 与启动行）。
            // **本地盘上只留骨架**（u77，2026-12-12）：正文类属性（system / messages / output）
            // 是从正文仓（`content/`，按 sha 去重）读的，盘上再存一份 8KB 截断串既不是原文
            // 又占地方 —— 真机实测：非 rpc span 里 **82% 的字节是这几串**（311KB/轮）。
            // 元数据（字节数 / 条数 / 工具名 / token / 耗时）全留着，所以「这一轮多大」照旧看得见。
            exporter: contentPolicySpanExporter(
                new FileSpanExporter({
                    dir: join(opts.home, 'log', 'trace'),
                    rotate: traceRotateOf(opts.envVars ?? process.env),
                }),
                { strip: true },
            ),
        }),
    ];
    // 标准 OTLP 出口（只认标准 OTEL_EXPORTER_OTLP_*；外部服务怎么选/怎么认证归 dev）
    const stripContent = !contentCapturePlanOf(opts.envVars ?? process.env).enabled;
    if (plan.endpoint !== undefined) {
        const headers = resolveOtlpAuth({ env, signal: 'traces' }).headers;
        processors.push(
            new BatchSpanProcessor({
                ...batchOptions,
                // 抽稀只作用于外送出口；本地文件 / 内存环恒全采
                exporter: sampledSpanExporter(
                    contentPolicySpanExporter(
                        redactingSpanExporter(new OTLPTraceExporter({ url: plan.endpoint, headers })),
                        { strip: stripContent },
                    ),
                    exportSampleRate,
                ),
            }),
        );
    }
    // 内存出口（u10）：最近 N 条留在进程里，界面/CLI 立刻能读 —— 不必等落盘那 5s 一批，
    // 也不必读 jsonl。**有界**（容量 500 / 单条属性 4KB），见 ./span-ring 的三条约束。
    //
    // `keep`：**纯调用级埋点（`diy2.rpc`）不进这个环**。
    // 用户 2026-12-09 问到「为啥挤出缓冲？我还在对话中呢？」—— 真因就是界面每 2 秒轮询，
    // 那些 RPC 自己也有 span，几分钟把 500 条灌满，把唯一想看的 turn/llm/tool 挤掉。
    // 那类 span 仍然进文件与外部后端（u9 的口径），只是不占「这一轮」的窗口。
    const spanRing = new SpanRing({
        capacity: DEFAULT_CAPACITY,
        maxAttrsBytes: DEFAULT_MAX_ATTRS_BYTES,
        keep: (span) => !String(span.name ?? '').startsWith('diy2.rpc'),
        // 正文不进内存环（u77）：环是「刚才跑了什么」的索引，正文按 turnId/seq 去正文仓取
        stripKeys: CONTENT_ATTRIBUTE_KEYS,
    });
    processors.push(ringSpanProcessor(spanRing));
    if (plan.console) processors.push(new BatchSpanProcessor({ ...batchOptions, exporter: new ConsoleSpanExporter() }));

    const provider = new TracerProvider({
        resource,
        // 全采：本地文件 / 内存环一条不丢；外送抽稀在各自的 `sampledSpanExporter` 里
        sampler: ALWAYS_ON,
        spanProcessors: processors,
    });
    trace.setGlobalTracerProvider(provider);
    /**
     * 装配自检：发一条 `diy2.probe`，看**内存环有没有真的收到**。
     *
     * 为什么用环当判据：它的 `onEnd` 是同步的（不靠批处理、不靠网络），所以「收不到」
     * 只可能是「埋点这一层根本没接上」—— 那正是需要喊的。文件出口是异步批处理，
     * 拿它当判据会把「还没到 5s」误判成「坏了」。
     *
     * 装配时就跑（不是等入口调）：两个入口（prod `index.ts` / dev `dev.ts`）共用这一处
     * 结论，谁也别漏调一个前置条件。
     */
    const probeOk = (() => {
        const before = spanRing.stats().received;
        const span = trace.getTracer('diy2:probe').startSpan('diy2.probe', {
            attributes: { 'diy2.probe.at': Date.now() },
        });
        span.end();
        return spanRing.stats().received > before;
    })();
    return {
        enabled: true,
        dir: plan.file ? join(opts.home, 'log', 'trace') : undefined,
        otlp: plan.endpoint,
        recentSpans: spanRing,
        probeOk,
        /** 退出前把还没 end 的 turn span 收掉（入口的 shutdown 调；见该字段注释） */
        endOpenSpans: (reason: string) => endOpenTurnSpans(reason),
        /**
         * **永不抛**（实测踩到）：出口连不上时 `BatchSpanProcessor` 的 export 回调报失败 ⇒
         * `provider.shutdown()` 会把这个 rejection **抛出来**。而 shutdown 在退出路径上 ——
         * 后端不在就退不掉进程，这条比丢 span 严重得多（观测是旁路，永不许挡主流程）。
         */
        shutdown: async () => {
            // **先把还在跑的 turn span 收掉，再 flush**：`diy2.turn` 只在 `end()` 时才交给出口，
            // 被重启砍断的轮（u81 真机：一天好几轮）不收尾就整条不落盘 —— 子 span 都在、turn 行没有。
            // 写在这里而不是各入口：prod / dev / 将来的入口都调 `shutdown()`，少写一处就漏一处。
            endOpenTurnSpans('shutdown');
            try {
                await provider.shutdown();
            } catch (error) {
                process.stderr.write(`[diy2] 调用链 shutdown 未完全成功（不影响退出）：${String(error)}\n`);
            }
        },
    };
}

