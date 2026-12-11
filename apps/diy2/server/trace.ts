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
// 采样：
//   · lab / dev（非 production）⇒ AlwaysOn（本地流量小，全留才比得出 before/after）
//   · production ⇒ ParentBased(TraceIdRatio(0.1))，可用 `OTEL_TRACES_SAMPLER_ARG` 覆盖
//   · 外层包 createAlwaysRecordSampler：**未采样的 trace 也记录**，这样 `onError` 那条路径
//     仍能拿到 span（导出与否由采样定，记录与否不该影响日志关联）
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
    ParentBasedSampler,
    TracerProvider,
    TraceIdRatioBasedSampler,
    type Sampler,
    type SpanProcessor,
} from '@opentelemetry/sdk-trace';
import { FileSpanExporter } from '@diy-agent/log';
import { contentCapturePlanOf } from '@diy-agent/entity-runtime';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { otlpExportsOf, type OtlpAuthSource } from './otlp';
import { contentPolicySpanExporter } from './content-policy';
import { redactingSpanExporter } from './redact';
import { ringSpanProcessor, SpanRing } from './span-ring';
import { sendTraceBatch, spoolingSpanExporter } from './spool';

/** 生产环境缺省采样率（10% 够看分布；出错那条另有 AlwaysRecord 兜底） */
const PROD_SAMPLE_RATE = 0.1;

/** 全采（`decision: 2` = RECORD_AND_SAMPLED）；不直接依赖 AlwaysOnSampler 是为了能构造参数化实例 */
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
    /** 运行环境（production 之外的都按 100% 采样） */
    env: string;
    /** 环境变量快照（测试注入；缺省 process.env） */
    envVars?: NodeJS.ProcessEnv;
}

export interface Tracing {
    /** 装没装（false = 全局仍是 noop；调用方据此决定要不要在启动行里说一句） */
    readonly enabled: boolean;
    /** 本地 trace 目录（人读 / grep 用；启动行里说出来，省得每次找） */
    readonly dir: string | undefined;
    /** 外部 OTLP 出口地址（没开 = undefined）；启动行里说一句，省得人猜「有没有推出去」 */
    readonly otlp: string | undefined;
    /**
     * **全部**外部出口（多后端同时推时用它；`otlp` 只是第一条，留给老调用方）。
     *
     * 为什么两个都要：`otlp` 已经进了启动行、`traces status` 与若干测试的断言；
     * 直接把它改成数组会波及一片。多出口是新增能力，加一个字段并行即可。
     */
    readonly exports: readonly { readonly name: string; readonly endpoint: string; readonly authSource: OtlpAuthSource }[];
    /** 认证头从哪来（`env` / `home` / `none` / `invalid`）；`invalid` 时启动行要喊一声 */
    readonly authSource: OtlpAuthSource;
    /**
     * 离线补发目录（只有开了外部出口才有）：发不出去的批次留在这里，恢复后可补发。
     * `undefined` = 没有外部出口 ⇒ 没有可补发的东西。
     */
    readonly spoolDir: string | undefined;
    /**
     * 内存里最近的 span（u10）；`enabled = false` 时是空实现。
     *
     * 给本机界面 / CLI 直接读：**不经过文件、不经过外部后端**，所以后端没配、连不上、
     * 或者只是「刚发生还没到批处理时间」时，这条路径照样有数据。
     */
    readonly recentSpans: SpanRing;
    /** 退出前 flush（BatchSpanProcessor 有缓冲） */
    shutdown(): Promise<void>;
}

/** 不装 provider 时的空实现（调用方不用到处判空） */
const DISABLED: Tracing = {
    enabled: false,
    dir: undefined,
    otlp: undefined,
    authSource: 'none',
    exports: [],
    spoolDir: undefined,
    // 未装配时给一个空 ring（调用方不用到处判空；容量为 1、永远空）
    recentSpans: new SpanRing({ capacity: 1 }),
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
    const endpoint = env['OTEL_EXPORTER_OTLP_ENDPOINT'];
    // 采样率：显式给了就用（0~1 之外的值当没给 —— 静默夹紧比抛错更适合"观测"这条旁路）
    const raw = env['OTEL_TRACES_SAMPLER_ARG'];
    const parsed = raw === undefined ? Number.NaN : Number.parseFloat(raw);
    const override = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : undefined;
    const sampleRate = override ?? PROD_SAMPLE_RATE;
    const otlp = endpoint !== undefined && endpoint !== '';
    return {
        enabled: !off,
        file: !off,
        // 关掉时连 endpoint 也不带出来：调用方拿 plan 说事时不会自相矛盾
        endpoint: !off && otlp ? endpoint : undefined,
        console: env['DIY2_TRACES'] === '1',
        sampleRate,
    };
}

/**
 * 采样器：非生产全采；生产按比例。
 *
 * 用的**是头采样**（span 创建时决定，父子跟随）：未采样的 span 不会进任何出口
 * （`BatchSpanProcessor.onEnd` 按 SAMPLED 位过滤），所以本地 lab 全采、生产 10%。
 * 不叠 `createAlwaysRecordSampler` —— 它只把 NOT_RECORD 升成 RECORD，导出器照样丢，
 * 白占内存（2026-12-01 读 SDK 源码后确认）。
 */
export function samplerOf(opts: { env: string; sampleRate: number }): Sampler {
    const root =
        opts.env === 'production' && opts.sampleRate < 1 ? new TraceIdRatioBasedSampler(opts.sampleRate) : ALWAYS_ON;
    return new ParentBasedSampler({ root });
}

/**
 * 装配 trace（进程级，一次）。
 *
 * 返回 `enabled=false` 时**什么都没装**（全局 tracer 仍是 noop）—— 这与日志不同：
 * 日志总要落文件，trace 没接收端就只是白白分配 id。
 */
export function installTracing(opts: TracingOptions): Tracing {
    const env = opts.envVars ?? process.env;
    const plan = tracingPlanOf(env);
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
            exporter: new FileSpanExporter({
                dir: join(opts.home, 'log', 'trace'),
                rotate: traceRotateOf(opts.envVars ?? process.env),
            }),
        }),
    ];
    // 外部出口：**可能有多条**（2026-12-09 用户裁「改 diy2 支持多出口」）。
    // 配置来源与去重都在 `otlpExportsOf` 一处（与 log.ts 共用，免得两条信号各读一套）。
    //
    // 每条出口**各自**一个 BatchSpanProcessor + 各自一个 spool 目录 —— 这是「一个后端挂了
    // 不能拖累另一个」的关键：共用队列的话，一个后端卡住会把批次积压到所有人的队列里。
    const exports = otlpExportsOf({ home: opts.home, env, signal: 'traces' });
    // 外送要不要带正文：与「捕获」拆开（u47）—— 捕获永远开（本地要能看全文），
    // 外送仍按 `DIY2_OTEL_CONTENT` 的三级裁决。关着就在导出侧把正文属性剔掉。
    const stripContent = !contentCapturePlanOf(opts.envVars ?? process.env).enabled;
    for (const item of exports) {
        // **出本机之前必须削绝对路径**（见 ./redact）：每条外部出口都是唯一漏斗 ——
        // 埋点那边不用记得每处都削，文件出口也不受影响（它仍留着全路径，排障用）。
        // 装配顺序**不能反**：`redact(spool(otlp))` —— redact 在外。
        // 因为 spool 序列化的是「它下游实际收到的那一份」：redact 在内时它拿到的是原始 span，
        // 盘上就会留一份未脱敏的正文，而「补发」绕过脱敏（实测踩到，见 server/spool.ts 文件头）。
        // 正文策略（u47）：**外送**受 `DIY2_OTEL_CONTENT` 控 —— 关着就把正文属性剔掉，
        // 元数据照发。顺序 content(redact(spool(otlp)))：两层都在 spool 之外，
        // 所以盘上留的、补发的，都是「实际会出去的」那一份（与 redact 同理）。
        const strip = stripContent;
        processors.push(
            new BatchSpanProcessor({
                ...batchOptions,
                exporter: contentPolicySpanExporter(
                    redactingSpanExporter(
                        spoolingSpanExporter({
                            // 每个后端一个子目录：互不覆盖，补发也各补各的
                            dir: join(opts.home, 'log', 'trace', 'spool', item.name),
                            // 自己发（不用 `OTLPTraceExporter`）：实测它在端点连不上时会把
                            // `ECONNREFUSED` 从 `provider.shutdown()` 抛出来，把进程带崩（见 ./spool 头注）
                            send: (body) => sendTraceBatch(item.endpoint, item.headers, body),
                        }),
                    ),
                    { strip },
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
        keep: (span) => !String(span.name ?? '').startsWith('diy2.rpc'),
    });
    processors.push(ringSpanProcessor(spanRing));
    if (plan.console) processors.push(new BatchSpanProcessor({ ...batchOptions, exporter: new ConsoleSpanExporter() }));

    const provider = new TracerProvider({
        resource,
        sampler: samplerOf({ env: opts.env, sampleRate: plan.sampleRate }),
        spanProcessors: processors,
    });
    trace.setGlobalTracerProvider(provider);
    return {
        enabled: true,
        dir: plan.file ? join(opts.home, 'log', 'trace') : undefined,
        // 多出口时 `otlp` 只报第一条（老字段，界面与日志还在用）；`exports` 是全量
        otlp: exports[0]?.endpoint,
        authSource: exports[0]?.authSource ?? 'none',
        exports: exports.map((item) => ({ name: item.name, endpoint: item.endpoint, authSource: item.authSource })),
        recentSpans: spanRing,
        // 只有开了外部出口才有可补发的东西（本地文件出口是同步写，没有「发不出去」这回事）
        spoolDir: exports.length === 0 ? undefined : join(opts.home, 'log', 'trace', 'spool'),
        /**
         * **永不抛**（实测踩到）：出口连不上时 `BatchSpanProcessor` 的 export 回调报失败 ⇒
         * `provider.shutdown()` 会把这个 rejection **抛出来**。而 shutdown 在退出路径上 ——
         * 后端不在就退不掉进程，这条比丢 span 严重得多（观测是旁路，永不许挡主流程）。
         */
        shutdown: async () => {
            try {
                await provider.shutdown();
            } catch (error) {
                process.stderr.write(`[diy2] 调用链 shutdown 未完全成功（不影响退出）：${String(error)}\n`);
            }
        },
    };
}
