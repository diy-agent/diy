// sample-gate.ts —— **外送侧**的「按 trace 抽」闸门（u81，2026-12-12）。
//
// ── 为什么采样必须挪到出口 ──
//   采样原来装在 provider 的 sampler 上（`ParentBasedSampler` + 生产 10%）。头采样决定的
//   是「这条 trace 不要了」—— **本地文件出口也一起没有**。真机证据（2026-12-12）：
//   `turns` 表今天 168 轮，盘上只有 23 轮有 span（13.7%），执行视图里那些轮整片空白，
//   而且没人知道它们只是「没被采样」，看上去跟「观测坏了」一模一样。
//   判据：采样管的是**花销**（外送后端按量计费 / 跨网带宽）；本地那 10MB×6 份是有限预算，
//   本来就该看全。位置放错一层，症状就是「观测说这件事没发生」。
//
// ── 现在的分工 ──
//   · provider 侧（`trace.ts` 的 `rootSamplerOf`）：`diy2.turn` / `diy2.probe` 永远采；
//     `diy2.rpc` 这类高频根仍按比例（它们只回答「哪个 RPC 慢」，不需要全量）。
//   · 外送侧（本文件）：每个出口前面一道闸，同一条 trace **要么整条发、要么整条不发** ——
//     按 traceId 定，不按 span（否则瀑布图会缺几截，比少一条 trace 更难读）。
//
// ⚠️ 闸门装在 spool **之外**（`sampled(content(redact(spool(otlp))))`）：不打算发的批次
// 不该先在盘上留一份，否则「补发」会把它们再发一遍。

import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';

/**
 * 这条 trace 要不要（按比例）。判据只看 traceId，**同一条 trace 永远同一个答案**。
 *
 * 取 traceId 的**后 32 位**当 0~1 的均匀分布（与 otel 的 ratio 采样同思路，取哪几位无所谓，
 * 只要求确定 + 分布均匀）。不认识的 traceId（不是常规十六进制）一律**放行**：
 * 静默丢数据的代价比多发一条大得多。
 */
export function traceIdRatioHit(traceId: string, rate: number): boolean {
    if (!(rate < 1)) return true;
    if (!(rate > 0)) return false;
    const value = Number.parseInt(traceId.slice(-8), 16);
    if (!Number.isFinite(value)) return true;
    return value / 0x1_0000_0000 < rate;
}

/**
 * 包一层 `SpanExporter`：按 traceId 比例放行。
 *
 * @param rate 1（或不小于 1）= 全发，直接返回原出口（零成本）
 */
export function sampledSpanExporter(inner: SpanExporter, rate: number): SpanExporter {
    if (!(rate < 1)) return inner;
    return {
        export: (spans: ReadableSpan[], done: (result: ExportResult) => void): void => {
            const kept = spans.filter((span) => traceIdRatioHit(span.spanContext().traceId, rate));
            // 整批都被筛掉也要回 SUCCESS：这不是失败，别让 BatchSpanProcessor 记一笔错
            if (kept.length === 0) {
                done({ code: ExportResultCode.SUCCESS });
                return;
            }
            inner.export(kept, done);
        },
        shutdown: () => inner.shutdown(),
        ...(inner.forceFlush === undefined ? {} : { forceFlush: () => inner.forceFlush?.() ?? Promise.resolve() }),
    };
}
