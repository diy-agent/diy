// redact.ts —— **出本机之前**把绝对路径削掉（diy2 的观测数据脱敏实现）。
//
// 判据（与 `docs/observability-privacy.md` 的清单逐条对应）：
//   · 绝对路径**不出本机**：出本机的那条出口（OTLP）里不出现真机路径 —— 目录部分换成 `<abs>`，
//     **最后一段（文件名 / 末级目录）与行号保留**（栈还能读、实例还能分辨）。
//   · 本地文件出口（`<home>/log/{trace,app}`）**不脱敏**：它本来就在本机，留着全路径更好排障。
//
// 为什么必须真的做，而不是只写文档：
//   实测（2026-12-08，本地 OTLP 收端抓包）—— `installTracing` 的 resource 里 `diy2.home`
//   是 `/Users/<用户名>/.diy2`，**随每一条 span** 上行；`recordException` 的
//   `exception.stacktrace` 在 **span 的 events 里**（不在 attributes 里）同样带 `/Users/<用户名>/...`。
//
// 为什么是包装 exporter 而不是改埋点：
//   埋点分散在 entity-runtime / session / agent，每处都记得削 = 迟早漏一处（且新加埋点不会想起来）。
//   exporter 是**所有出口数据的唯一漏斗**，在这里削一次，覆盖面是全称的。
//
// 为什么不改 `sanitize.ts`：那个是本地落盘用的（还要人读全路径排障），语义不同。

import type { Attributes, AttributeValue } from '@opentelemetry/api';
import type { ExportResult } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import type { LogRecordExporter, ReadableLogRecord } from '@opentelemetry/sdk-logs';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

/** 被削掉的目录部分的替身（读到它就知道「这里原本是台机器上的某个路径」） */
export const ABS_PLACEHOLDER = '<abs>';

/**
 * Unix 绝对路径：以 `/` 开头的多段路径。
 *
 * 前面必须是分隔符（行首 / 空白 / 引号 / 括号 / `=` / 逗号 / 冒号 / 花括号 / 中括号），
 * 或者一串斜杠（`file:///Users/…` —— 那本身就是本机绝对路径，必须削）。
 *
 * 这样 `https://api.x.com/v1/traces` 里的 `/v1`、`/traces` 不会被误命中：它们前面分别是
 * `m` 与 `m`（主机名的一部分），URL 的路径段不是本机路径，削了没意义。
 * 而 `file:///Users/x.ts` 前面是 `///` ⇒ 命中，削成 `file:///<abs>/x.ts`。
 */
const UNIX_ABS = /(^|[\s"'(=[{,:]|\/{2,})(\/(?:[A-Za-z0-9._@+~-]+\/)*[A-Za-z0-9._@+~-]+)/g;
/** Windows 盘符路径（`C:\x\y`）：同一条纪律 */
const WIN_ABS = /(^|[\s"'(=[{,:])([A-Za-z]:\\(?:[^\\\s"')]+\\?)+)/g;

/**
 * 一个路径 → 削过的样子。
 *
 * **留最后一段**：`/Users/ccc/git/x/run/diy2/lab` → `<abs>/lab`。全削成 `<abs>` 会看不出
 * 「是哪个 lab / 哪个文件」，而最后一段既不含用户名也不含机器布局 —— 这是「能排障」与
 * 「不出本机」之间唯一站得住的分界。
 */
function clipPath(path: string): string {
    const sep = path.includes('\\') ? '\\' : '/';
    const parts = path.split(sep).filter((part) => part !== '');
    const last = parts[parts.length - 1];
    // 只有一段（`/tmp`）：也照削 —— 否则 `/Users` 这种会被原样放行
    return last === undefined ? ABS_PLACEHOLDER : `${ABS_PLACEHOLDER}${sep}${last}`;
}

/** 文本里所有绝对路径 → 削过的样子（**这才是「出本机」的唯一判据**） */
export function redactText(text: string): string {
    if (text === '') return text;
    return text
        .replace(UNIX_ABS, (_m, lead: string, path: string) => `${lead}${clipPath(path)}`)
        .replace(WIN_ABS, (_m, lead: string, path: string) => `${lead}${clipPath(path)}`);
}

/** 单个属性值脱敏；数 / 布尔原样（不可能是路径） */
export function redactValue(value: AttributeValue): AttributeValue {
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value)) return value.map((item) => redactValue(item) as AttributeValue);
    return value;
}

/** 属性表脱敏（`gen_ai.input.messages` 是 JSON 串，一次替换就覆盖里面所有路径） */
export function redactAttributes(attrs: Attributes | undefined): Attributes | undefined {
    if (attrs === undefined) return undefined;
    const out: Attributes = {};
    for (const [key, value] of Object.entries(attrs)) out[key] = redactValue(value) as AttributeValue;
    return out;
}

/**
 * span 的 `resource` 属性单独处理：`diy2.home` 这类**整值就是路径**的字段走 `clipPath`
 * （`/Users/ccc/.diy2` → `<abs>/.diy2`，仍能看出是哪个数据根），其余照常削。
 *
 * 实例区分不靠它：`diy2.launch`（prod / lab / test）与 `service.instance.id` 都在。
 */
function redactResourceAttributes(attrs: Attributes): Attributes {
    const out: Attributes = {};
    for (const [key, value] of Object.entries(attrs)) {
        out[key] = typeof value === 'string' && isWholePath(value) ? clipPath(value) : (redactValue(value) as AttributeValue);
    }
    return out;
}

/** 整值就是一个绝对路径（去空白后以 `/` 或 `X:\` 开头，且其中没有空格） */
function isWholePath(text: string): boolean {
    const trimmed = text.trim();
    if (trimmed === '' || /\s/.test(trimmed)) return false;
    return trimmed.startsWith('/') || /^[A-Za-z]:\\/.test(trimmed);
}

/**
 * 包一层 `SpanExporter`：出本机之前把所有绝对路径削掉。
 *
 * **不就地改**原 span：同一个 `ReadableSpan` 会先后交给文件出口与 OTLP 出口，
 * 就地改会把本地文件里的全路径也一起削了（那份恰恰是排障用的）。
 *
 * 造替身的方式：保留原型与自有属性描述符，只覆盖 `attributes` / `events` / `resource` 三项
 * —— `spanContext()`、`duration`、`status` 都在原型上（getter / 方法），这样它们照旧可用。
 */
export function redactingSpanExporter(inner: SpanExporter): SpanExporter {
    // 同一个原始 resource → 削好的那份（`otlp-transformer` 按 resource **对象身份**分组，
    // 每个 span 各造一个会让 resourceSpans 碎成一堆）
    const resources = new WeakMap<object, ReadableSpan['resource']>();
    return {
        export: (spans: ReadableSpan[], done: (result: ExportResult) => void): void => {
            const safe = spans.map((span) => {
                let resource = resources.get(span.resource);
                if (resource === undefined) {
                    resource = resourceFromAttributes(redactResourceAttributes(span.resource.attributes));
                    resources.set(span.resource, resource);
                }
                return redactedSpanOf(span, resource);
            });
            inner.export(safe, done);
        },
        shutdown: () => inner.shutdown(),
        ...(inner.forceFlush === undefined ? {} : { forceFlush: () => inner.forceFlush?.() ?? Promise.resolve() }),
    };
}

function redactedSpanOf(span: ReadableSpan, resource: ReadableSpan['resource']): ReadableSpan {
    const copy = Object.create(
        Object.getPrototypeOf(span) as object,
        Object.getOwnPropertyDescriptors(span),
    ) as ReadableSpan;
    return Object.assign(copy, {
        attributes: redactAttributes(span.attributes) ?? {},
        // 事件也要削：`recordException` 把 `exception.stacktrace` 放在**事件属性**里
        // （不是 span 属性）—— 只削 attributes 会漏掉栈这条最典型的路径泄漏。
        events: span.events.map((event) => ({
            name: event.name,
            time: event.time,
            attributes: redactAttributes(event.attributes ?? {}) ?? {},
        })),
        links: span.links.map((link) => ({
            context: link.context,
            attributes: redactAttributes(link.attributes) ?? {},
        })),
        resource,
    });
}

/**
 * 包一层 `LogRecordExporter`：与 span 侧同一条纪律。
 *
 * 日志侧要削的比 trace 侧多：本地 app 日志里绝对路径是常态（工具输出路径、worktree 目录、
 * 异常栈），随便一条就能拼出机器布局。
 */
export function redactingLogExporter(inner: LogRecordExporter): LogRecordExporter {
    const resources = new WeakMap<object, ReadableLogRecord['resource']>();
    return {
        export: (records: ReadableLogRecord[], done: (result: ExportResult) => void): void => {
            inner.export(
                records.map((record) => {
                    let resource = resources.get(record.resource);
                    if (resource === undefined) {
                        resource = resourceFromAttributes(redactResourceAttributes(record.resource.attributes));
                        resources.set(record.resource, resource);
                    }
                    return redactedLogOf(record, resource);
                }),
                done,
            );
        },
        shutdown: () => inner.shutdown(),
        forceFlush: () => inner.forceFlush(),
    };
}

/**
 * 日志记录脱敏。
 *
 * ⚠️ 不能用 `{ ...record }` 造替身：`LogRecordImpl` 的 `body` / `hrTime` / `severityNumber`
 * 都是**原型上的 getter**，展开只看自有属性 ⇒ 副本上这些字段全成 `undefined`，
 * 导出器编码时会失败（实测：body 丢光、一条都发不出去）。所以保留原型与描述符，
 * 再用 own property 覆盖需要改的那几项（own 数据属性会遮蔽原型 getter）。
 *
 * 另外 `exception.*` 不用单独处理 —— `LogRecordImpl` 在**构造时**就把 Error 摊成
 * `exception.type/message/stacktrace` 三个属性（源码 `_setException`），
 * 上面那一行 `redactAttributes` 已经覆盖了栈里的路径。
 */
function redactedLogOf(record: ReadableLogRecord, resource: ReadableLogRecord['resource']): ReadableLogRecord {
    const copy = Object.create(
        Object.getPrototypeOf(record) as object,
        Object.getOwnPropertyDescriptors(record),
    ) as ReadableLogRecord;
    const body = record.body;
    return Object.defineProperties(copy, {
        body: {
            value: typeof body === 'string' ? redactText(body) : body,
            writable: true,
            enumerable: true,
            configurable: true,
        },
        attributes: {
            value: redactAttributes(record.attributes) ?? {},
            writable: true,
            enumerable: true,
            configurable: true,
        },
        resource: { value: resource, writable: true, enumerable: true, configurable: true },
    }) as ReadableLogRecord;
}
