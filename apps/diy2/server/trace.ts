// trace.ts —— diy2 的 OTel 调用链装配（装配层：**只有这里** import trace SDK）
//
// 与 ./log 同一分层：业务包只 `import { trace } from '@opentelemetry/api'`（拿接口），
// 装 provider / exporter / 采样器只在这里。判据可 grep：`pkgs.ts/*/src` 里搜不到 `sdk-trace`。
//
// 开关（一处裁决，免得三个入口各说一套）：
//   · `OTEL_EXPORTER_OTLP_ENDPOINT` 为空 ⇒ **不装 provider**（全局仍是 noop，行为与改造前一模一样）
//   · `DIY2_TRACES=0` ⇒ 强制关（本地压测 / 排查"是不是埋点拖慢的"时用）
//   · `DIY2_TRACES=1` + 没 endpoint ⇒ 用 ConsoleSpanExporter（span 打到终端，只验埋点对不对）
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
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
    BatchSpanProcessor,
    ConsoleSpanExporter,
    ParentBasedSampler,
    TracerProvider,
    TraceIdRatioBasedSampler,
    createAlwaysRecordSampler,
    type Sampler,
} from '@opentelemetry/sdk-trace';
import { hostname } from 'node:os';

/** 生产环境缺省采样率（10% 够看分布；出错那条另有 AlwaysRecord 兜底） */
const PROD_SAMPLE_RATE = 0.1;

/** 全采（`decision: 2` = RECORD_AND_SAMPLED）；不直接依赖 AlwaysOnSampler 是为了能构造参数化实例 */
const ALWAYS_ON: Sampler = { shouldSample: () => ({ decision: 2 }), toString: () => 'AlwaysOn' };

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
    /** 退出前 flush（BatchSpanProcessor 有缓冲） */
    shutdown(): Promise<void>;
}

/** 不装 provider 时的空实现（调用方不用到处判空） */
const DISABLED: Tracing = { enabled: false, shutdown: () => Promise.resolve() };

/**
 * 从环境变量裁决「这次要不要开、怎么开」。
 *
 * 抽成纯函数是为了可测：真装 provider 会写全局单例，一个进程只能来一次。
 */
export function tracingPlanOf(env: NodeJS.ProcessEnv): {
    enabled: boolean;
    endpoint: string | undefined;
    /** 没 endpoint 但 `DIY2_TRACES=1`：打到终端（只验埋点） */
    console: boolean;
    sampleRate: number;
} {
    if (env['DIY2_TRACES'] === '0') return { enabled: false, endpoint: undefined, console: false, sampleRate: 0 };
    const endpoint = env['OTEL_EXPORTER_OTLP_ENDPOINT'];
    // 采样率：显式给了就用（0~1 之外的值当没给 —— 静默夹紧比抛错更适合"观测"这条旁路）
    const raw = env['OTEL_TRACES_SAMPLER_ARG'];
    const parsed = raw === undefined ? Number.NaN : Number.parseFloat(raw);
    const override = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : undefined;
    const sampleRate = override ?? PROD_SAMPLE_RATE;
    if (endpoint !== undefined && endpoint !== '') {
        return { enabled: true, endpoint, console: false, sampleRate };
    }
    if (env['DIY2_TRACES'] === '1') return { enabled: true, endpoint: undefined, console: true, sampleRate };
    return { enabled: false, endpoint: undefined, console: false, sampleRate };
}

/** 采样器：非生产全采；生产按比例 + 未采样也记录（日志仍要 trace_id） */
export function samplerOf(opts: { env: string; sampleRate: number }): Sampler {
    const root = opts.env === 'production' && opts.sampleRate < 1 ? new TraceIdRatioBasedSampler(opts.sampleRate) : ALWAYS_ON;
    return createAlwaysRecordSampler(new ParentBasedSampler({ root }));
}

/**
 * 装配 trace（进程级，一次）。
 *
 * 返回 `enabled=false` 时**什么都没装**（全局 tracer 仍是 noop）—— 这与日志不同：
 * 日志总要落文件，trace 没接收端就只是白白分配 id。
 */
export function installTracing(opts: TracingOptions): Tracing {
    const plan = tracingPlanOf(opts.envVars ?? process.env);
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

    const exporter =
        plan.console || plan.endpoint === undefined
            ? new ConsoleSpanExporter()
            : new OTLPTraceExporter({ url: `${plan.endpoint.replace(/\/$/, '')}/v1/traces` });

    const provider = new TracerProvider({
        resource,
        sampler: samplerOf({ env: opts.env, sampleRate: plan.sampleRate }),
        spanProcessors: [
            new BatchSpanProcessor({
                exporter,
                // 队列 2048 / 批 512 / 5s 一推：默认值已够，写出来是为了"改的时候知道在哪改"
                maxQueueSize: 2048,
                maxExportBatchSize: 512,
                scheduledDelayMillis: 5_000,
                exportTimeoutMillis: 30_000,
            }),
        ],
    });
    trace.setGlobalTracerProvider(provider);
    return {
        enabled: true,
        shutdown: () => provider.shutdown(),
    };
}
