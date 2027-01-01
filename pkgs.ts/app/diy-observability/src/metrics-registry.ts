import { performance } from 'node:perf_hooks';

import { SpanStatusCode, trace } from '@opentelemetry/api';

// metrics-registry.ts —— op / RPC 耗时的进程内 histogram（零依赖，避免跨包循环）。
//
// 为什么单独一个模块而不塞进 prom-metrics.ts：`loop-lag.ts` 的 `timed` 要往里记 op，
// 而 prom-metrics.ts 反过来 import loop-lag 的类型。若让两者互相 import 就成环了。
// registry 谁都不依赖，loop-lag / app / prom-metrics 都单向依赖它。
//
// 为什么不用 OTel SDK：规格见 ~/.diy/docs-archive/plans/2026-11-28-observability-metrics-export.md，
// 第一版只服务本机观察，指标名按 OTel 约定（秒），将来换 OTLP 导出时格式不变。
// 这里只提供 histogram 的累加与 Prometheus 文本渲染，采样器在别处。
//
// 2026-12-08 起它还叠一层 **span**（u9）：`wrapHandlers` 是所有 RPC 方法的唯一入口，
// 在这里打一根 `diy.rpc` 比在每个 handler 里各写一遍强（新方法天然被覆盖）。
// 两件事记在一起是因为**同一处**（`wrapHandlers`）—— 不是因为它俩同类。

/** 取一次 tracer（没装 provider 时拿到的是 noop，零成本） */
const tracer = trace.getTracer('diy:runtime');

/** 耗时 bucket（秒）；op / rpc 共用一套，覆盖 5ms ~ 10s */
const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

interface Histogram {
    help: string;
    /** label 名顺序固定，渲染时按此顺序输出 */
    labelNames: readonly string[];
    /** key = label 值按 `\x00` 拼；value = 累加器 */
    series: Map<string, { count: number; sum: number; buckets: number[] }>;
}

const histograms = new Map<string, Histogram>();

function define(name: string, help: string, labelNames: readonly string[]): Histogram {
    let h = histograms.get(name);
    if (h === undefined) {
        h = { help, labelNames, series: new Map() };
        histograms.set(name, h);
    }
    return h;
}

// 先声明，保证即使没有任何样本，/metrics 里也有 HELP/TYPE（Prometheus 约定）。
define('diy_op_duration_seconds', '同步重活（timed/timedAsync）耗时，全量采样', ['op']);
define('diy_rpc_server_duration_seconds', 'RPC 方法耗时（unary）', ['rpc_method', 'rpc_status']);

interface Counter {
    help: string;
    /** label 名顺序固定，渲染时按此顺序输出 */
    labelNames: readonly string[];
    /** key = label 值按 `\x00` 拼；value = 累计值 */
    series: Map<string, number>;
}

const counters = new Map<string, Counter>();

/** 声明一个 counter（与 histogram 分开存；渲染时 TYPE counter） */
export function defineCounter(name: string, help: string, labelNames: readonly string[]): void {
    if (counters.has(name)) return;
    counters.set(name, { help, labelNames, series: new Map() });
}

/**
 * 给 counter 加一笔；labels 按声明时的 labelNames 顺序给值。
 * 未声明的名字不记（与 recordDuration 同一条纪律：拼错名字不该悄悄建 series）。
 */
export function recordCounter(name: string, labels: readonly string[], delta = 1): void {
    const c = counters.get(name);
    if (c === undefined) return;
    const key = labels.join('\x00');
    c.series.set(key, (c.series.get(key) ?? 0) + delta);
}

// 前端 DOM 干扰事件（2026-12-23）：attribution 分开「外部干扰」与「未知 / app 错误」，
// 否则扩展 / 翻译改写造成的报错会被算进 app 自身的错误率。
defineCounter('diy_client_dom_incidents_total', '前端 DOM 干扰事件（按归因 / 来源 / 严重度）', [
    'attribution',
    'source',
    'severity',
]);
// 轮次收尾结局（Work #331 u1）：按 `TurnEndReason.type` 分档计数 ——
// 失败率 = 非 completed 占比（completed 是唯一正常档）。
defineCounter('diy_turn_outcome_total', '轮次收尾结局计数（按 TurnEndReason.type；失败率看非 completed）', ['outcome']);
// 观测巡检发现（Work #338 u5）：按 kind / severity 计数（每一条 onFinding 记一笔）。
defineCounter('diy_watch_findings_total', '巡检发现计数（按 kind / severity）', ['kind', 'severity']);

/** 记录一次耗时；labels 按声明时的 labelNames 顺序给值 */
export function recordDuration(name: string, labels: readonly string[], seconds: number): void {
    const h = histograms.get(name);
    if (h === undefined) return; // 未声明的指标不记（拼错名字不该悄悄建 series）
    const key = labels.join('\x00');
    let entry = h.series.get(key);
    if (entry === undefined) {
        entry = { count: 0, sum: 0, buckets: DURATION_BUCKETS.map(() => 0) };
        h.series.set(key, entry);
    }
    entry.count += 1;
    entry.sum += seconds;
    DURATION_BUCKETS.forEach((bound, index) => {
        if (seconds <= bound) entry!.buckets[index]! += 1;
    });
}

/**
 * 给 RPC handlers 的叶子函数包一层耗时记录，返回同形状的新对象（不改原对象）。
 * handlers 是 `{ chats: { list: fn }, bots: { update: fn } }` 这种嵌套对象；
 * 只包函数叶子，方法名 = 路径 join('.')（chat.list），**不含任何 id 参数**（无高基数）。
 * 只对 unary（返回 Promise 的函数）计时；流式 generator 自行打点。
 */
/**
 * RPC 失败时的出口（`wrapHandlers` 调的）。
 *
 * 为什么要这个钩子：这里只记耗时与 span，**不写日志** —— 于是 handler 抛什么
 * （比如 SQLite 的 `database is locked`）在盘上一行都没有，人只能看到界面上的四个字
 * （2026-12-10 用户报）。日志实现属于宿主，这里只留一个口子，别把 log 依赖引进来。
 */
export interface HandlerHooks {
    readonly onError?: (method: string, error: unknown) => void;
}

export function wrapHandlers<T>(handlers: T, prefix = '', hooks: HandlerHooks = {}): T {
    if (typeof handlers === 'function') {
        const method = prefix === '' ? 'anonymous' : prefix;
        return ((...args: unknown[]) => {
            const started = performance.now();
            // 一次 RPC 调用一根 span（u9）：父 = 当前 active（通常是 turn，也可能是 UI 触发的
            // 裸调用）。**方法名进属性、参数不进** —— 参数里有用户原话与 id，属于高基数 + 敏感。
            const span = tracer.startSpan('diy.rpc', {
                attributes: { 'diy.rpc.method': method, 'diy.rpc.kind': 'unary' },
            });
            let result: unknown;
            try {
                result = (handlers as (...a: unknown[]) => unknown)(...args);
            } catch (error) {
                // 同步抛（SQLite 的写锁就是这样抛的）也得走到出口，否则盘上一行日志都没有
                try {
                    hooks.onError?.(method, error);
                } catch {
                    // 同上：记日志失败不该盖掉原始错误
                }
                recordDuration('diy_rpc_server_duration_seconds', [method, 'error'], (performance.now() - started) / 1000);
                span.recordException(error instanceof Error ? error : String(error));
                span.setStatus({ code: SpanStatusCode.ERROR });
                span.end();
                throw error;
            }
            const finish = (status: string): void => {
                recordDuration(
                    'diy_rpc_server_duration_seconds',
                    [method, status],
                    (performance.now() - started) / 1000,
                );
                span.setAttribute('diy.rpc.status', status);
                span.setAttribute('diy.rpc.ms', Math.round(performance.now() - started));
                if (status === 'ok') span.end();
            };
            if (result !== null && typeof result === 'object' && typeof (result as Promise<unknown>).then === 'function') {
                return (result as Promise<unknown>).then(
                    (value) => {
                        finish('ok');
                        return value;
                    },
                    (error: unknown) => {
                        finish('error');
                        try {
                            hooks.onError?.(method, error);
                        } catch {
                            // 记日志本身失败不该盖掉原始错误
                        }
                        // 失败要看得出「哪一层报的」：异常进 span（与日志同一口径的 exception.*）
                        span.recordException(error instanceof Error ? error : String(error));
                        span.setStatus({ code: SpanStatusCode.ERROR });
                        span.end();
                        throw error;
                    },
                ) as T;
            }
            finish('ok');
            return result as T;
        }) as T;
    }
    if (handlers !== null && typeof handlers === 'object' && !Array.isArray(handlers)) {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(handlers as Record<string, unknown>)) {
            out[key] = wrapHandlers(value, prefix === '' ? key : `${prefix}.${key}`, hooks);
        }
        return out as T;
    }
    return handlers;
}

/** 渲染成 Prometheus 文本（histogram：各 le 的 bucket + sum + count） */
export function renderMetricsRegistry(): string {
    const lines: string[] = [];
    for (const [name, h] of histograms) {
        lines.push(`# HELP ${name} ${h.help}`, `# TYPE ${name} histogram`);
        for (const [key, entry] of h.series) {
            const values = key.split('\x00');
            const pairs = h.labelNames.map((label, i) => `${label}="${values[i] ?? ''}"`).join(',');
            DURATION_BUCKETS.forEach((bound, index) => {
                const tail = pairs === '' ? `le="${String(bound)}"` : `${pairs},le="${String(bound)}"`;
                lines.push(`${name}_bucket{${tail}} ${String(entry.buckets[index])}`);
            });
            const infTail = pairs === '' ? 'le="+Inf"' : `${pairs},le="+Inf"`;
            lines.push(
                `${name}_bucket{${infTail}} ${String(entry.count)}`,
                `${name}_sum{${pairs}} ${String(entry.sum)}`,
                `${name}_count{${pairs}} ${String(entry.count)}`,
            );
        }
    }
    for (const [name, c] of counters) {
        lines.push(`# HELP ${name} ${c.help}`, `# TYPE ${name} counter`);
        for (const [key, value] of c.series) {
            const values = key.split('\x00');
            const pairs = c.labelNames.map((label, i) => `${label}="${values[i] ?? ''}"`).join(',');
            lines.push(`${name}${pairs === '' ? '' : `{${pairs}}`} ${String(value)}`);
        }
    }
    return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}
