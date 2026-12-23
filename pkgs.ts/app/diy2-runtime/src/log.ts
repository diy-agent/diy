// log.ts —— diy2 的应用日志装配（##482：业务包只用 OTel 接口，**只有装配层** import SDK）
//
// 落地两处：
//   · `<home>/log/app/YYYY-MM-DD.log` —— jsonl，一行一条 FileLogEntry（按天切、按大小轮转，
//     可 grep、跨重启留存）
//   · 终端 —— 一行 `<at> <LEVEL> [source] msg k=v  trace_id=… span_id=…`（启动期人要看端口 / UI 路径；
//     ERROR 走 stderr）。**时间 / 级别 / trace 与 jsonl 同一套口径**（`recordAtOf` / `levelOf` /
//     `validSpanContext` 都从 @diy-agent/log 取，不在这里再算一份）：
//     2026-12-23 用户：「控制台日志没有时间，需要和 otel 对齐」。
//
// 为什么还要终端 exporter 而不是继续用 `console.*`：**一处写日志、两处落地**。
// 之前 `console.error(error)` 把 SDK 的整棵 RetryError 树（errors[3] 每层都带 responseBody /
// responseHeaders / 完整 messages 与 tools）倒进终端 —— 既看不清，又没进文件（重启即失）。
// 现在错误由装配层统一渲染成一行，原始对象进 jsonl 的 `data` / `err` 字段。
//
// 来源（source）命名：`diy2:<模块>`，如 `diy2:boot` / `diy2:app` / `diy2:registry`。

import { hostname } from 'node:os';
import { join } from 'node:path';

import { logs, type LogRecord } from '@opentelemetry/api-logs';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { ExportResult } from '@opentelemetry/core';
import {
    BatchLogRecordProcessor,
    LoggerProvider,
    SimpleLogRecordProcessor,
    type LogRecordExporter,
    type LogRecordProcessor,
    type ReadableLogRecord,
} from '@opentelemetry/sdk-logs';
import {
    child,
    FileLogRecordExporter,
    formatLocalTime,
    isLogLevel,
    levelOf,
    recordAtOf,
    severityOf,
    validSpanContext,
    type ChildLogger,
    type ExportResultCallback,
    type ExportedLogRecord,
} from '@diy-agent/log';
import { otlpExportsOf, type OtlpAuthSource } from './otlp';
import { redactingLogExporter } from './redact';
import { DEFAULT_COOLDOWN_MS, DEFAULT_MAX_FAILURES, ExportGuard, registerExportGuard } from './export-guard';

export type { ChildLogger };

/**
 * 终端一行：`<at> <LEVEL> [source] msg  key=value  trace_id=… span_id=…`
 *
 * `at` / `LEVEL` / `trace_id` / `span_id` 与落盘 jsonl **同一套口径**（取自 @diy-agent/log，
 * 不是这里再拼一份）—— 否则控制台看到的时刻与 `log/app/*.log` 对不上，也没法拿它去 grep trace。
 * 长值截断（终端不是给机器读的）。
 */
export function terminalLineOf(record: ExportedLogRecord): { readonly line: string; readonly error: boolean } {
    const at = recordAtOf(record);
    const level = levelOf(record);
    const source = record.instrumentationScope.name;
    const body = typeof record.body === 'string' ? record.body : JSON.stringify(record.body);
    const data = record.attributes ?? {};
    const pairs = Object.entries(data)
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([key, value]) => `${key}=${clip(value)}`)
        .join(' ');
    const span = validSpanContext(record.spanContext);
    const trace = span === undefined ? '' : `  trace_id=${span.trace_id} span_id=${span.span_id}`;
    const line = `${at} ${level.toUpperCase().padEnd(5)} [${source}] ${body ?? ''}${pairs === '' ? '' : `  ${pairs}`}${trace}`;
    return { line, error: (record.severityNumber ?? 0) >= 17 };
}

/** 终端出口：把 OTel 记录写成人看的一行（error 走 stderr，其余 stdout） */
class TerminalLogRecordExporter {
    export(records: readonly ExportedLogRecord[], resultCallback: ExportResultCallback): void {
        for (const record of records) {
            // error 走 stderr（`diy2 web` 会把子进程 stderr 标红，一眼能看见）；
            // 其余走 stdout —— 与改造前 `console.log` / `console.error` 的分工一致。
            const { line, error } = terminalLineOf(record);
            const stream = error ? process.stderr : process.stdout;
            stream.write(`${line}\n`);
        }
        resultCallback({ code: 0 });
    }

    /** 终端是同步写，没有缓冲要冲 —— 但接口要求得有 */
    forceFlush(): Promise<void> {
        return Promise.resolve();
    }

    shutdown(): Promise<void> {
        return Promise.resolve();
    }
}

function clip(value: unknown): string {
    const text = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
    return text.length <= 120 ? text : `${text.slice(0, 117)}…`;
}

/** 外送出口状态的日志（只在挂起 / 恢复时喊；缺省写 stderr —— 这时 boot 日志句柄还没造好） */
function exportLogOf(): (level: 'info' | 'warn', message: string, detail?: Record<string, unknown>) => void {
    return (level, message, detail) => {
        process.stderr.write(
            `${formatLocalTime(new Date())} ${level === 'warn' ? 'WARN ' : 'INFO '} [diy2:export] ${message} ${JSON.stringify(detail ?? {})}\n`,
        );
    };
}

/**
 * 给日志外送出口包一层熔断（##110）：挂起中**直接丢**（不交给下游 exporter、不刷 diag）；
 * 成功 / 失败回报 guard（与 trace 侧 `spoolingSpanExporter` 同一套语义）。
 */
function guardedLogExporter(inner: LogRecordExporter, guard: ExportGuard): LogRecordExporter {
    return {
        export: (records: ReadableLogRecord[], done: (result: ExportResult) => void): void => {
            if (!guard.allow()) {
                done({ code: 0 });
                return;
            }
            inner.export(records, (result) => {
                if (result.code === 0) guard.recordSuccess();
                else guard.recordFailure(result.error);
                done(result);
            });
        },
        shutdown: () => inner.shutdown(),
        forceFlush: () => inner.forceFlush(),
    };
}

export interface AppLog {
    /** 取一个固定来源的句柄（进程内可反复取，OTel 按 name 复用 logger） */
    open(source: string): ChildLogger;
    /** 外部 OTLP 日志出口的地址（没开 = undefined）；启动行里说一句，省得人猜「日志上去了吗」 */
    readonly otlp: string | undefined;
    /** 认证头从哪来（`env` / `home` / `none` / `invalid`）；`invalid` 时启动行要喊一声 */
    readonly authSource: OtlpAuthSource;
    /** **全部**外部日志出口（多后端同时推时用它；`otlp` 只是第一条，留给老调用方） */
    readonly exports: readonly {
        readonly name: string;
        readonly endpoint: string;
        readonly authSource: OtlpAuthSource;
    }[];
    /** 把缓冲里的记录立刻落盘（测试 / 「崩溃前先保存现场」用；正常退出用 shutdown） */
    flush(): Promise<void>;
    /** 退出前 flush（BatchLogRecordProcessor 有缓冲） */
    shutdown(): Promise<void>;
}

/**
 * 装配全局 logger。
 *
 * @param opts.home    数据根（日志落 `<home>/log/app`，与其余运行产物同根，清 home 就清干净）
 * @param opts.level   级别（`DIY_LOG_LEVEL`，缺省 info）
 * @param opts.env     运行环境（production / development / test）—— 进 `deployment.environment.name`
 * @param opts.launch  入口名（prod / lab / staging…）—— 进 `diy2.launch`
 * @param opts.envVars 环境快照（测试注入；缺省 `process.env`）—— 只用来读标准 OTel 开关
 *
 * `env` / `launch` 必须与 `installTracing` 传同一份：后端上「哪条日志属于哪个实例」全靠这两个属性，
 * 两边不一致就变成「日志是 prod、链路是 lab」这种最难查的偏差。
 */
export function installAppLog(opts: {
    home: string;
    level?: string | undefined;
    env?: string | undefined;
    launch?: string | undefined;
    envVars?: NodeJS.ProcessEnv;
}): AppLog {
    const level = opts.level !== undefined && isLogLevel(opts.level) ? opts.level : 'info';
    const env = opts.envVars ?? process.env;
    // 外部出口：**可能有多条**（与 ./trace 同一份配置裁决 `otlpExportsOf`，
    // 免得出现「trace 进了两个后端、日志只进一个」这种查起来最费劲的偏差）
    const exports = otlpExportsOf({ home: opts.home, env, signal: 'logs' });
    const processors: LogRecordProcessor[] = [
        new BatchLogRecordProcessor({
            exporter: new FileLogRecordExporter({
                dir: join(opts.home, 'log', 'app'),
                rotate: { maxBytes: 10 * 1024 * 1024, maxFiles: 5, maxDays: 14 },
                // 日志自身写盘失败不许把 app 带崩，也不能递归写日志
                onError: (error) => {
                    process.stderr.write(`[diy2] 应用日志写盘失败：${String(error)}\n`);
                },
            }),
        }),
        new SimpleLogRecordProcessor({ exporter: new TerminalLogRecordExporter() }),
    ];
    for (const item of exports) {
        // 熔断（##110）：与 trace 侧同一套（见 ./export-guard）—— 后端拒收（403）时
        // 挂起，不再每批把日志往一个已经不收的后端推（SDK 那边会一直重试 / 刷 diag）
        const guard = new ExportGuard({
            maxFailures: DEFAULT_MAX_FAILURES,
            cooldownMs: DEFAULT_COOLDOWN_MS,
            home: opts.home,
            signal: 'logs',
            name: item.name,
            endpoint: item.endpoint,
            log: exportLogOf(),
        });
        registerExportGuard(opts.home, guard);
        // 与 ./trace 同一条纪律：出本机之前削掉绝对路径（见 ./redact）
        processors.push(
            new BatchLogRecordProcessor({
                exporter: guardedLogExporter(
                    redactingLogExporter(new OTLPLogExporter({ url: item.endpoint, headers: item.headers })),
                    guard,
                ),
            }),
        );
    }
    const provider = new LoggerProvider({
        // 与 ./trace 同名的 resource：不给的话日志按 `unknown_service` 上行，
        // 在 Logfire 那边就与 trace 分成两个「服务」，日志↔链路串不起来
        resource: resourceFromAttributes({
            'service.name': env['OTEL_SERVICE_NAME'] ?? 'diy2',
            'service.version': '0.0.1',
            'service.instance.id': `${hostname()}-${String(process.pid)}`,
            'diy2.home': opts.home,
            // 与 ./trace 同一组：没有这两条，日志就分不清 prod / lab / 哪个 worktree
            ...(opts.env === undefined ? {} : { 'deployment.environment.name': opts.env }),
            ...(opts.launch === undefined ? {} : { 'diy2.launch': opts.launch }),
        }),
        processors,
        // 级别过滤交给 SDK（Logger.enabled 按 minimumSeverity 丢记录）
        loggerConfigurator: () => ({ enabled: true, minimumSeverity: severityOf(level), traceBased: false }),
    });
    logs.setGlobalLoggerProvider(provider);
    return {
        open: (source: string) => child(`diy2:${source}`, provider),
        otlp: exports[0]?.endpoint,
        authSource: exports[0]?.authSource ?? 'none',
        exports: exports.map((item) => ({ name: item.name, endpoint: item.endpoint, authSource: item.authSource })),
        flush: () => provider.forceFlush().catch(() => undefined),
        // 与 ./trace 同一条纪律：出口连不上时 SDK 会把失败 reject 出来，而这是退出路径 ——
        // 观测是旁路，永不许因为「后端不在」就退不掉进程（实测踩到）。
        shutdown: async () => {
            try {
                await provider.shutdown();
            } catch (error) {
                process.stderr.write(`[diy2] 应用日志 shutdown 未完全成功（不影响退出）：${String(error)}\n`);
            }
        },
    };
}

/** 未装配时（单测 / dev 直接 import app）也能拿到 noop 句柄 —— OTel 默认 provider 就是 noop */
export function openLog(source: string): ChildLogger {
    return child(`diy2:${source}`, logs);
}

export type { LogRecord };
