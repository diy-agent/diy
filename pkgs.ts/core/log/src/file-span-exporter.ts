// file-span-exporter.ts —— `FileSpanExporter`：把 OTel span 写成 **一行一条** 的 jsonl。
//
// 为什么要有（自包含）：trace 的常规出路是「推到外部 collector」，可 diy2 是单机应用，
// 本机走一遍 OTLP 环回再落盘纯属折腾 —— 进程内直接落文件，`<home>/log/trace/` 与
// `<home>/log/app/` 同根同轮转口径（按天切 + 按大小滚 + 按天清），清 home 就清干净。
// OTLP 仍保留为「额外出口」：给了 `OTEL_EXPORTER_OTLP_ENDPOINT` 就两边同时写。
//
// 落盘形态（一行一个 span，字段名就是 grep 契约）：
//   {"at":"2026-12-01T07:30:00.000+0800","trace_id":"…","span_id":"…","parent_id":"…",
//    "name":"diy2.turn","duration_ms":1234,"status":"ok","attrs":{…}}
//
// 与 file-exporter.ts 同样**不 import OTel SDK 的类型**（判据 2 的 grep）：本类按
// `SpanExporter` 的结构实现（export / forceFlush / shutdown），由装配层做兼容性校验。

import { Buffer } from 'node:buffer';
import { appendFile, mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { localISOString } from '@diy-agent/time';
import { dayKey, pruneDays, rotateFiles } from './rotate.js';
import { SPAN_IDENTITY_KEYS, sanitizeData } from './sanitize.js';
import type { ExportResultCallback, FileExporterOptions, FileSpanEntry, RotateOptions } from './types.js';

const DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5;
const DEFAULT_MAX_DAYS = 14;
/**
 * attrs 的字节上限。
 *
 * **从 2048 提到 16 KB**（2026-12-06）：以前这个数假设「span 属性就是几个短键值」，
 * 但观测正文落地后 `gen_ai.input.messages` 一个键就能有 8 KB（已被上游预算卡过）。
 * 2048 会让这类 span 整个被丢成 `{truncated:true}` —— 实测一条 7746 字节的 llm span 属性
 * 直接只剩截断标记，等于「埋点做了、文件里没有」。
 *
 * 为什么不需要担心无限大：上游（`llm-content.ts`）已经把正文总字节预算卡在 8 KB，
 * 这里只是让出口不比入口更严。
 */
const DEFAULT_MAX_ATTRS_BYTES = 16 * 1024;
/** 单行兜底上限（比 attrs 预算宽：还要装 trace 三件套 / 名字 / 时长等外壳） */
const MAX_RECORD_BYTES = 32 * 1024;
const EXPORT_SUCCESS = 0;
const EXPORT_FAILED = 1;

interface ResolvedOptions {
    readonly dir: string;
    readonly maxBytes: number;
    readonly maxFiles: number;
    readonly maxDays: number;
    readonly maxAttrsBytes: number;
    readonly onError: (error: unknown) => void;
}

function defaultOnError(error: unknown): void {
    try {
        const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        process.stderr.write(`[diy-log] 写 trace 失败：${text}\n`);
    } catch {
        // 连 stderr 都写不了就放弃：观测是旁路，不许把 app 带崩
    }
}

function numberOr(value: number | undefined, fallback: number): number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function resolveOptions(options: FileExporterOptions): ResolvedOptions {
    if (typeof options.dir !== 'string' || options.dir.trim() === '') {
        throw new Error('FileSpanExporter: dir 必填（trace 目录）');
    }
    const rotate: RotateOptions = options.rotate ?? {};
    return {
        dir: options.dir,
        maxBytes: numberOr(rotate.maxBytes, DEFAULT_MAX_BYTES),
        maxFiles: Math.floor(numberOr(rotate.maxFiles, DEFAULT_MAX_FILES)),
        maxDays: Math.floor(numberOr(rotate.maxDays, DEFAULT_MAX_DAYS)),
        maxAttrsBytes: numberOr(options.maxDataBytes, DEFAULT_MAX_ATTRS_BYTES),
        onError: options.onError ?? defaultOnError,
    };
}

/** hrTime（[秒, 纳秒]）→ Date */
function hrTimeToDate(hrTime: readonly [number, number]): Date {
    const [seconds, nanos] = hrTime;
    return new Date(seconds * 1000 + Math.floor(nanos / 1_000_000));
}

/** OTel SpanStatusCode：0 = unset / 1 = ok / 2 = error */
function statusOf(code: number | undefined): string {
    if (code === 2) return 'error';
    if (code === 1) return 'ok';
    return 'unset';
}

/**
 * 一条 span → entry（trace 三件套 + 名字 + 时长 + 状态 + 属性）。
 *
 * 导出给**内存级存储**用：落盘与「内存里最近 N 条」必须是同一个形状，
 * 否则读的人要按来源分两套解析（而它们说的是同一件事）。
 */
export function spanEntryOf(
    span: ExportedSpan,
    maxAttrsBytes: number,
    /**
     * 用这份属性代替 `span.attributes`（内存出口要「压大留小」，见 `span-ring`）。
     *
     * 为什么不直接传一个 `{ ...span, attributes }` 的浅拷贝：`spanContext()` / `duration`
     * 在**原型**上，展开就没了 —— 拿到的是 `undefined`，一调就抛（实测：内存出口里
     * 带正文的 llm span 一条都进不去，其它的都在）。这条坑 2026-12-08 在 OTel 的
     * span 替身上踩过一次，这次是同一个。
     */
    attributes?: Readonly<Record<string, unknown>>,
): FileSpanEntry {
    const start = hrTimeToDate(span.startTime);
    const ctx = span.spanContext();
    const parent = span.parentSpanContext;
    // 身份键必须保住（2026-12-12 真机：整块丢导致某房间的 span 按房间筛一条都找不到）
    const attrs = sanitizeData(attributes ?? span.attributes ?? {}, maxAttrsBytes, { keepKeys: SPAN_IDENTITY_KEYS });
    const durationMs = span.duration[0] * 1000 + Math.round(span.duration[1] / 1_000_000);
    return {
        at: localISOString(start),
        trace_id: ctx.traceId,
        span_id: ctx.spanId,
        ...(parent === undefined || parent.spanId === '' ? {} : { parent_id: parent.spanId }),
        name: span.name,
        duration_ms: durationMs,
        status: statusOf(span.status?.code),
        ...(attrs === undefined ? {} : { attrs }),
    };
}

function buildLine(entry: FileSpanEntry): string {
    const line = `${JSON.stringify(entry)}\n`;
    if (Buffer.byteLength(line, 'utf8') <= MAX_RECORD_BYTES) return line;
    // 兜底：保结构、丢属性 —— 但**身份键仍要留**（否则这条 span 连属于哪个房间都不知道，
    // 等于没写；见 `SPAN_IDENTITY_KEYS` 的注释）。正常路径到不了这里：attrs 预算 ≤ 兜底的一大半。
    const identity: Record<string, unknown> = {};
    for (const key of SPAN_IDENTITY_KEYS) {
        const value = entry.attrs?.[key];
        if (value !== undefined) identity[key] = value;
    }
    return `${JSON.stringify({ ...entry, attrs: { ...identity, truncated: true } })}\n`;
}

async function fileSize(file: string): Promise<number> {
    try {
        return (await stat(file)).size;
    } catch (error) {
        if (typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            return 0;
        }
        throw error;
    }
}

function asError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

/**
 * 导出器看到的最小 span 形状：结构化兼容 OTel 的 `ReadableSpan`，
 * 但**不 import SDK 类型**；装配层传给 `BatchSpanProcessor` 时由 TS 校验兼容性。
 */
export interface ExportedSpan {
    readonly name: string;
    readonly spanContext: () => { readonly traceId: string; readonly spanId: string };
    readonly parentSpanContext?: { readonly traceId: string; readonly spanId: string } | undefined;
    readonly startTime: readonly [number, number];
    readonly duration: readonly [number, number];
    readonly status?: { readonly code?: number } | undefined;
    readonly attributes?: Readonly<Record<string, unknown>> | undefined;
}

/**
 * OTel span 导出器：jsonl + 按天切 + 按大小轮转（与 FileLogRecordExporter 同一套 rotate）。
 *
 * @example
 *   const exporter = new FileSpanExporter({ dir: join(home, 'log', 'trace') });
 *   new BatchSpanProcessor({ exporter });
 */
export class FileSpanExporter {
    private readonly options: ResolvedOptions;
    private day?: string;
    private size = 0;
    private prepared = false;
    private closed = false;
    private chain: Promise<void> = Promise.resolve();

    constructor(options: FileExporterOptions) {
        this.options = resolveOptions(options);
    }

    /** SpanExporter.export —— 排队写，失败不抛（观测是旁路） */
    export(spans: readonly ExportedSpan[], resultCallback: ExportResultCallback): void {
        if (this.closed) {
            resultCallback({ code: EXPORT_FAILED, error: new Error('FileSpanExporter: shutdown 之后不能再 export') });
            return;
        }
        const task = this.chain.then(async () => {
            try {
                for (const span of spans) await this.write(span);
                resultCallback({ code: EXPORT_SUCCESS });
            } catch (error) {
                this.options.onError(error);
                resultCallback({ code: EXPORT_FAILED, error: asError(error) });
            }
        });
        this.chain = task.then(
            () => undefined,
            () => undefined,
        );
    }

    /** SpanExporter.forceFlush —— 等已入队的都落盘 */
    forceFlush(): Promise<void> {
        return this.chain;
    }

    async shutdown(): Promise<void> {
        this.closed = true;
        await this.chain;
    }

    private async write(span: ExportedSpan): Promise<void> {
        const entry = spanEntryOf(span, this.options.maxAttrsBytes);
        const at = hrTimeToDate(span.startTime);
        const day = dayKey(at);
        const file = join(this.options.dir, `${day}.jsonl`);
        if (this.day !== day) {
            this.day = day;
            this.prepared = false;
        }
        if (!this.prepared) {
            await mkdir(this.options.dir, { recursive: true });
            this.prepared = true;
            if (this.options.maxDays > 0) {
                // 清理失败不挡写入：报一声继续（与日志导出器同款取舍）
                await pruneDays(this.options.dir, this.options.maxDays, day, 'jsonl').catch((error: unknown) =>
                    this.options.onError(error),
                );
            }
            this.size = await fileSize(file);
        }
        const line = buildLine(entry);
        const bytes = Buffer.byteLength(line, 'utf8');
        if (this.options.maxBytes > 0 && this.size > 0 && this.size + bytes > this.options.maxBytes) {
            await rotateFiles(file, this.options.maxFiles);
            this.size = 0;
        }
        await appendFile(file, line, 'utf8');
        this.size += bytes;
    }
}
