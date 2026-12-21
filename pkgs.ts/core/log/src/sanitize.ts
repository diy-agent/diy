// sanitize.ts — 把任意值压成「可安全写盘」的形状（不写大对象 / 不因循环引用崩 / 不丢栈）
//
// 判据（##482）：`data` 超限截断（不写整个大对象）、`err` 字段带栈。
// OTel 的 attributes 是扁平的 AnyValue，但调用方可能把任意对象塞进来 —— 这里统一有界化。

import { Buffer } from 'node:buffer';
import { localISOString } from '@diy-agent/time';
import type { FileLogError } from './types.js';

/**
 * 字符串字段的显示上限（人读的一行，不是数据仓库）。
 *
 * ⚠️ 它是个**独立于 `maxDataBytes` 的隐式上限**（2026-12-06 踩到）：整块预算调大到 16 KB 后，
 * 字符串仍然在 2000 字被砍 —— 一条 6 KB 的 `gen_ai.input.messages` 会静默变成 2000 字，
 * 而且**带一条 `…(+N chars)` 尾巴**（不像 `{truncated:true}` 那么显眼，很容易被当成全文）。
 * 处理：带上限参数随 `maxDataBytes` 一起走（见 `sanitizeData`），不再用死数。
 */
const DEFAULT_MAX_STRING = 2000;
const MAX_ARRAY = 50;
const MAX_KEYS = 100;
const MAX_DEPTH = 6;
const MAX_STACK = 4000;
const MAX_CAUSE = 500;

/** 字符串上限与整块预算的关系：单个值最多占预算的一半（剩下的留其余键） */
function stringLimitOf(maxBytes: number): number {
    return Math.max(DEFAULT_MAX_STRING, Math.floor(maxBytes / 2));
}

/** 截断文本并标出丢了多长（读日志的人要知道「不是全文」） */
export function truncateText(value: string, max: number): string {
    if (value.length <= max) return value;
    return `${value.slice(0, max)}…(+${value.length - max} chars)`;
}

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/** 任意值 → JSON 安全的形状（深度 / 数组长度 / 键数 / 字符串长度都有界；循环引用标 `[circular]`） */
export function sanitizeValue(
    value: unknown,
    depth = 0,
    seen = new WeakSet<object>(),
    maxString = DEFAULT_MAX_STRING,
): unknown {
    if (value === null || value === undefined) return value;
    switch (typeof value) {
        case 'string':
            return truncateText(value, maxString);
        case 'number':
            return Number.isFinite(value) ? value : String(value);
        case 'boolean':
            return value;
        case 'bigint':
            return `${value}n`;
        case 'symbol':
            return value.toString();
        case 'function':
            return `[function ${value.name || 'anonymous'}]`;
        default:
            break;
    }
    if (value instanceof Uint8Array) return `[bytes:${value.byteLength}]`;
    if (depth >= MAX_DEPTH) return '[depth-limit]';
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    // Date 值按本包同一口径（本地 + 偏移）：同一份日志里两种时间格式并存 = 读的人要来回换算
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : localISOString(value);
    if (value instanceof Error) return toLogError(value);
    if (Array.isArray(value)) {
        const out = value.slice(0, MAX_ARRAY).map((item) => sanitizeValue(item, depth + 1, seen, maxString));
        if (value.length > MAX_ARRAY) out.push(`…(+${value.length - MAX_ARRAY} items)`);
        return out;
    }
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record).slice(0, MAX_KEYS)) {
        out[key] = sanitizeValue(record[key], depth + 1, seen, maxString);
    }
    const total = Object.keys(record).length;
    if (total > MAX_KEYS) out['…'] = `(+${total - MAX_KEYS} keys)`;
    return out;
}

/**
 * span 上的**身份键**：超预算时要保住的那几个。
 *
 * 为什么必须保（2026-12-12 真机踩到）：整块超预算就整体换成 `{truncated:true, bytes}`，
 * 于是 `diy2.room.id` / `diy2.turn.id` 跟正文一起消失 —— 实测某个房间（`01a25af7`）
 * 今天 8 条 `diy2.llm.request` 全是这样落盘的，按房间筛 span 一条都找不到，
 * 用户看到的是「这个房间没有 trace」。身份键是**索引**，不是内容，丢了整条数据就没法归属。
 */
export const SPAN_IDENTITY_KEYS = [
    'diy2.room.id',
    'diy2.turn.id',
    'diy2.bot.id',
    'diy2.model.key',
    'gen_ai.conversation.id',
    'gen_ai.agent.id',
] as const;

/**
 * attributes（去掉 exception.* 之后的部分）→ 落盘的 data。
 *
 * 整块超过 `maxBytes` 时：**没有 `keepKeys` 就整块换成截断标记**（不做「按 key 砍」，
 * 半个对象比没有更容易误导排查）；给了 `keepKeys`（span 出口传 `SPAN_IDENTITY_KEYS`）
 * 就反过来 —— 身份键留原值、其余大值逐个压成短摘要，仍超才只留身份键。
 */
export function sanitizeData(
    attributes: Readonly<Record<string, unknown>> | undefined,
    maxBytes: number,
    options: { readonly keepKeys?: readonly string[] } = {},
): Readonly<Record<string, unknown>> | undefined {
    if (attributes === undefined) return undefined;
    // 单字符串上限随整块预算走：否则「预算调到 16 KB」也会在 2000 字处静默砍
    const safe = sanitizeValue(attributes, 0, new WeakSet<object>(), stringLimitOf(maxBytes));
    if (!isObject(safe)) return undefined;
    if (Object.keys(safe).length === 0) return undefined;
    const bytes = Buffer.byteLength(JSON.stringify(safe), 'utf8');
    if (bytes <= maxBytes) return safe;

    const keep = new Set(options.keepKeys ?? []);
    if (keep.size === 0) {
        // `bytes` 报的是**原始**大小，不是 sanitize 后的大小：读日志的人要知道丢了多大的东西。
        // （以前报的是砍过之后的值，于是 6 KB 的东西损坏成 2030 字节，看不出原量。）
        return { truncated: true, bytes: originalBytesOf(attributes) };
    }

    const original = originalBytesOf(attributes);
    let clipped = false;
    const squeezed: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(safe)) {
        if (keep.has(key)) {
            squeezed[key] = value;
            continue;
        }
        clipped = true;
        squeezed[key] = clipForBudget(value);
    }
    if (Buffer.byteLength(JSON.stringify(squeezed), 'utf8') <= maxBytes) {
        return clipped ? { ...squeezed, truncated: true, bytes: original } : squeezed;
    }
    // 极端（身份键自己就超预算 / 键太多）：只留身份键 + 标记
    const only: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(safe)) if (keep.has(key)) only[key] = value;
    return { ...only, truncated: true, bytes: original };
}

/** 超预算时一个大值的降级形态：字符串留头部 + 尾巴写明砍了多少，其余给结构化标记 */
function clipForBudget(value: unknown): unknown {
    if (typeof value === 'string') {
        const limit = 200;
        return value.length <= limit ? value : `${value.slice(0, limit)}…(+${String(value.length - limit)} chars)`;
    }
    if (Array.isArray(value)) return { truncated: true, count: value.length };
    if (typeof value === 'object' && value !== null) {
        let bytes = 0;
        try {
            bytes = Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
        } catch {
            /* 循环引用：给个不带体积的标记 */
        }
        return bytes === 0 ? { truncated: true } : { truncated: true, bytes };
    }
    return value;
}

/** 原始大小（不限深度地量；量不出来就给 0，不抛） */
function originalBytesOf(value: unknown): number {
    try {
        return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
    } catch {
        return 0;
    }
}

/** 错误对象 → `{ name, message, stack?, cause? }`；非 Error 也收（排查时不许因为类型不对就丢） */
export function toLogError(value: unknown): FileLogError {
    const error = value instanceof Error ? value : undefined;
    const name = error?.name ?? 'NonError';
    const message = truncateText(error?.message ?? String(value), DEFAULT_MAX_STRING);
    const info: FileLogError = {
        name,
        message,
        ...(error?.stack === undefined ? {} : { stack: truncateText(error.stack, MAX_STACK) }),
    };
    const cause = error?.cause;
    if (cause !== undefined && cause !== null) {
        const text = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
        return { ...info, cause: truncateText(text, MAX_CAUSE) };
    }
    return info;
}

/** OTel 语义约定里的异常属性（SDK 从 `exception: Error` 自动生成这三个） */
const EXCEPTION_TYPE = 'exception.type';
const EXCEPTION_MESSAGE = 'exception.message';
const EXCEPTION_STACK = 'exception.stacktrace';
const EXCEPTION_CAUSE = 'exception.cause';

/**
 * 从 attributes 里把 `exception.*` 还原成 `err`，其余键留给 `data`。
 * （OTel 把 `LogRecord.exception` 摊成这三个属性，落盘时还原成人读的 `err` 对象。）
 */
export function splitException(attributes: Readonly<Record<string, unknown>>): {
    rest: Record<string, unknown>;
    err?: FileLogError;
} {
    const rest: Record<string, unknown> = { ...attributes };
    const type = rest[EXCEPTION_TYPE];
    const message = rest[EXCEPTION_MESSAGE];
    const stack = rest[EXCEPTION_STACK];
    const cause = rest[EXCEPTION_CAUSE];
    delete rest[EXCEPTION_TYPE];
    delete rest[EXCEPTION_MESSAGE];
    delete rest[EXCEPTION_STACK];
    delete rest[EXCEPTION_CAUSE];
    if (type === undefined && message === undefined) return { rest };
    return {
        rest,
        err: {
            name: truncateText(String(type ?? 'Error'), 200),
            message: truncateText(String(message ?? ''), DEFAULT_MAX_STRING),
            ...(stack === undefined ? {} : { stack: truncateText(String(stack), MAX_STACK) }),
            ...(cause === undefined ? {} : { cause: truncateText(String(cause), MAX_CAUSE) }),
        },
    };
}

/** OTel `body` → 一行 msg（字符串直接用；对象有界化后 JSON，避免 `[object Object]`） */
export function bodyToMessage(body: unknown): string {
    if (typeof body === 'string') return truncateText(body, DEFAULT_MAX_STRING);
    if (body === undefined || body === null) return '';
    if (typeof body === 'number' || typeof body === 'boolean' || typeof body === 'bigint') return String(body);
    try {
        return truncateText(JSON.stringify(sanitizeValue(body)), DEFAULT_MAX_STRING);
    } catch {
        return '[unserializable body]';
    }
}
