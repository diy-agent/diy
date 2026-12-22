// content-policy.ts —— **出本机之前**按开关把「正文类属性」剔掉（u47）。
//
// ── 为什么要多这一层（用户 2026-12-10 裁「拆 + 给本地加体积上限」）──
//   原来一个 `DIY2_OTEL_CONTENT` 同时管两件事：本地落盘带不带正文、外送带不带正文。
//   于是生产上关掉外送 ⇒ 本地也拿不到正文 ⇒ 执行视图只能看 80 字 preview，做不了逐行 diff。
//   现在拆开：
//     · **捕获永远开**（`capturePlanOf`）—— 本地 jsonl / inspect 永远有全文，数据不出本机；
//     · **外送**按 `contentCapturePlanOf` 裁决 —— 关着就在这里把正文属性剔掉，
//       元数据（字节数 / 指纹 / 条数 / 工具名）照发，于是「这一轮多大」仍然看得出。
//
// ── 为什么在导出侧剔，而不是捕获时不给 ──
//   span 是**一根对象**，会先后交给文件出口与外送出口（见 `server/trace.ts` 的装配顺序）。
//   捕获时按外送开关决定 ⇒ 本地也一起没了。只有「按出口分别处理」才能做到
//   「同一根 span：文件里带全文，出本机不带」。
//
// 纪律与 `server/redact.ts` 一致：**不就地改**原 span（文件出口还要用原对象），造替身。

import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

/** 正文类属性键：这些键里装的是「模型/工具实际看到的文本」，外送开关关着时不能出去 */
export const CONTENT_ATTRIBUTE_KEYS: readonly string[] = [
    // semconv 标准键
    'gen_ai.input.messages',
    'gen_ai.output.messages',
    'gen_ai.system_instructions',
    // Langfuse 语义的那几个（工具入参 / 结果、观察体）
    'langfuse.observation.input',
    'langfuse.observation.output',
    // 我们自己的正文键（有的话）
    'diy2.content',
];

/**
 * 包一层 `SpanExporter`：`strip` 为真时去掉正文属性，其余照发。
 *
 * @param strip 是否剔正文（= 外送开关关着）
 */
export function contentPolicySpanExporter(inner: SpanExporter, options: { strip: boolean }): SpanExporter {
    if (!options.strip) return inner;
    return {
        export: (spans: ReadableSpan[], done: (result: ExportResult) => void): void => {
            inner.export(
                spans.map((span) => strippedSpanOf(span)),
                done,
            );
        },
        shutdown: () => inner.shutdown(),
        ...(inner.forceFlush === undefined ? {} : { forceFlush: () => inner.forceFlush?.() ?? Promise.resolve() }),
    };
}

/** 造一份「属性里没有正文」的替身（原型与其它自有属性原样保留：`spanContext()` 在原型上） */
function strippedSpanOf(span: ReadableSpan): ReadableSpan {
    const attributes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(span.attributes ?? {})) {
        if (CONTENT_ATTRIBUTE_KEYS.includes(key)) continue;
        attributes[key] = value;
    }
    const copy = Object.create(
        Object.getPrototypeOf(span) as object,
        Object.getOwnPropertyDescriptors(span),
    ) as ReadableSpan;
    return Object.assign(copy, { attributes });
}
