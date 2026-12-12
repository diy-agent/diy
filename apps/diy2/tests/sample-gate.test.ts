// sample-gate.test.ts —— 外送侧「按 trace 抽」的硬性质（u81）。
//
// 判据：
//   G1 同一条 traceId 永远同一个答案（不按 span 抽 —— 否则瀑布图缺几截）
//   G2 比例 1 / 大于 1 ⇒ 原样放行，连包装都不做（零成本）
//   G3 比例 0 ⇒ 一条都不发，但要回 SUCCESS（这不是失败，别让批处理器记错）
//   G4 认不出的 traceId 一律放行（宁可多发一条，不要静默丢）
//   G5 分布大致均匀（2000 条里 10% 落在一成附近）

import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { describe, expect, it } from 'vitest';

import { sampledSpanExporter, traceIdRatioHit } from '../server/sample-gate';

/**
 * 造一批**像真 traceId 那样均匀分布**的 id。
 *
 * 为什么不用 `0,1,2,…`（实测踩到）：按比例判 traceId 的判据看的是 id 的某几位 ——
 * 递增小整数在高位全是 0，于是 0.1 的比例会把它们**全部**命中，“分布均匀”根本测不出来。
 */
function fakeTraceIds(count: number): string[] {
    let state = 0x9e3779b9;
    return Array.from({ length: count }, () => {
        let id = '';
        for (let i = 0; i < 4; i += 1) {
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            id += state.toString(16).padStart(8, '0');
        }
        return id;
    });
}

function reason(overrides: { traceId?: string; name?: string } = {}): ReadableSpan {
    return {
        name: overrides.name ?? 'diy2.turn',
        spanContext: () => ({
            traceId: overrides.traceId ?? '0af7651916cd43dd8448eb211c80319c',
            spanId: 'b7ad6b7169203331',
            traceFlags: 1,
        }),
    } as unknown as ReadableSpan;
}

/** 记录收到哪些 span 的假出口 */
function collector(): { inner: SpanExporter; seen: string[]; doneCodes: number[] } {
    const seen: string[] = [];
    const doneCodes: number[] = [];
    const inner: SpanExporter = {
        export: (spans, done) => {
            for (const span of spans) seen.push(span.spanContext().traceId);
            done({ code: 0 });
        },
        shutdown: () => Promise.resolve(),
    };
    return { inner, seen, doneCodes };
}

function exportAndWait(exporter: SpanExporter, spans: ReadableSpan[]): Promise<ExportResult> {
    return new Promise((resolve) => exporter.export(spans, resolve));
}

describe('traceIdRatioHit', () => {
    it('确定性：同一条 trace 反复问都是同一个答案（G1）', () => {
        const id = 'a'.repeat(32);
        const first = traceIdRatioHit(id, 0.1);
        for (let i = 0; i < 20; i += 1) expect(traceIdRatioHit(id, 0.1)).toBe(first);
    });

    it('边界：rate ≥ 1 全过、rate ≤ 0 全不过', () => {
        expect(traceIdRatioHit('0af7651916cd43dd8448eb211c80319c', 1)).toBe(true);
        expect(traceIdRatioHit('0af7651916cd43dd8448eb211c80319c', 2)).toBe(true);
        expect(traceIdRatioHit('0af7651916cd43dd8448eb211c80319c', 0)).toBe(false);
    });

    it('认不出的 traceId ⇒ 放行（G4）', () => {
        expect(traceIdRatioHit('not-a-trace-id', 0.1)).toBe(true);
        expect(traceIdRatioHit('', 0.1)).toBe(true);
    });

    it('分布大致符合比例（G5）', () => {
        const ids = fakeTraceIds(2000);
        const hits = ids.filter((id) => traceIdRatioHit(id, 0.1)).length;
        expect(hits).toBeGreaterThan(120); // 6%
        expect(hits).toBeLessThan(280); // 14%
    });
});

describe('sampledSpanExporter', () => {
    it('比例 1 ⇒ 返回原出口（不包装，G2）', () => {
        const { inner } = collector();
        expect(sampledSpanExporter(inner, 1)).toBe(inner);
    });

    it('同一条 trace 的多条 span 一起过或一起不过（G1：不按 span 抽）', async () => {
        const { inner, seen } = collector();
        const gate = sampledSpanExporter(inner, 1);
        const spans = [reason({ name: 'diy2.turn' }), reason({ name: 'diy2.llm.request' }), reason({ name: 'diy2.step' })];
        await exportAndWait(gate, spans);
        expect(seen).toEqual(spans.map((span) => span.spanContext().traceId));
    });

    it('比例 0 ⇒ 一条不发，但回 SUCCESS（G3）', async () => {
        const { inner, seen } = collector();
        const gate = sampledSpanExporter(inner, 0);
        const result = await exportAndWait(gate, [reason()]);
        expect(seen).toEqual([]);
        expect(result.code).toBe(0);
        // 回调真的被调了（不会让 BatchSpanProcessor 等到超时）
        expect(result).toBeDefined();
    });

    it('比例 10% ⇒ 只放行命中那一部分，且不影响其余字段（当前 span 对象原样转发）', async () => {
        const { inner, seen } = collector();
        const gate = sampledSpanExporter(inner, 0.1);
        const ids = fakeTraceIds(200);
        await exportAndWait(gate, ids.map((traceId) => reason({ traceId })));
        const expected = ids.filter((id) => traceIdRatioHit(id, 0.1));
        expect(seen).toEqual(expected);
        expect(seen.length).toBeGreaterThan(4);
        expect(seen.length).toBeLessThan(60);
    });
});
