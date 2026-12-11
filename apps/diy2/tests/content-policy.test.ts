// content-policy.test.ts —— 外送侧剔正文（u47）。
//
// 用户 2026-12-10 裁：正文捕获拆两个开关 —— **本地永远带正文**（界面要能逐行 diff），
// **外送**仍按 `DIY2_OTEL_CONTENT` 控。这里钉的是「外送这一步真的会剔掉」：
//   P1 开关关着（strip）⇒ 正文类属性消失，元数据（字节数 / 指纹 / 条数 / 工具名）照发
//   P2 开关开着 ⇒ 一根属性都不动（原样透传，连对象身份都不变）
//   P3 不就地改原 span —— 同一根 span 还要交给本地文件出口，那份必须仍是全文

import type { ExportResult } from '@opentelemetry/core';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { describe, expect, it } from 'vitest';

import { CONTENT_ATTRIBUTE_KEYS, contentPolicySpanExporter } from '../server/content-policy';

function fakeSpan(attributes: Record<string, unknown>): ReadableSpan {
    return { name: 'diy2.llm.request', attributes } as unknown as ReadableSpan;
}

function captureExporter(): { exporter: SpanExporter; got: () => ReadableSpan[] } {
    let received: ReadableSpan[] = [];
    return {
        exporter: {
            export: (spans: ReadableSpan[], done: (result: ExportResult) => void): void => {
                received = spans;
                done({ code: 0 });
            },
            shutdown: () => Promise.resolve(),
        },
        got: () => received,
    };
}

const ATTRS = {
    'gen_ai.input.messages': '[{"role":"user","parts":[{"type":"text","content":"用户原话"}]}]',
    'gen_ai.system_instructions': '你是 bot',
    'gen_ai.output.messages': '[{"role":"assistant"}]',
    'diy2.request.messages_bytes': 1234,
    'diy2.request.system_hash': 'abc123',
    'diy2.request.tool_names': 'bash,read',
};

describe('P1 外送开关关着：正文剔掉、元数据照发', () => {
    it('正文键全消失，字节 / 指纹 / 名单还在', () => {
        const { exporter, got } = captureExporter();
        contentPolicySpanExporter(exporter, { strip: true }).export([fakeSpan({ ...ATTRS })], () => {});
        const [span] = got();
        for (const key of CONTENT_ATTRIBUTE_KEYS) expect(span!.attributes[key]).toBeUndefined();
        expect(span!.attributes['diy2.request.messages_bytes']).toBe(1234);
        expect(span!.attributes['diy2.request.system_hash']).toBe('abc123');
        expect(span!.attributes['diy2.request.tool_names']).toBe('bash,read');
    });

    it('原型上的东西还在（spanContext / duration 不是自有属性）', () => {
        const proto = { spanContext: () => ({ traceId: 't' }) };
        const span = Object.assign(Object.create(proto) as ReadableSpan, {
            name: 'x',
            attributes: { 'gen_ai.input.messages': '内容' },
        });
        const { exporter, got } = captureExporter();
        contentPolicySpanExporter(exporter, { strip: true }).export([span], () => {});
        const [out] = got() as unknown as { spanContext: () => { traceId: string } }[];
        expect(out!.spanContext().traceId).toBe('t');
    });
});

describe('P2/P3 开关开着 / 不就地改', () => {
    it('开关开着：原样透传（连对象都是同一个）', () => {
        const { exporter, got } = captureExporter();
        const span = fakeSpan({ ...ATTRS });
        contentPolicySpanExporter(exporter, { strip: false }).export([span], () => {});
        expect(got()[0]).toBe(span);
    });

    it('剔的时候不动原 span —— 本地文件出口还要用全文', () => {
        const { exporter } = captureExporter();
        const span = fakeSpan({ ...ATTRS });
        contentPolicySpanExporter(exporter, { strip: true }).export([span], () => {});
        expect(span.attributes['gen_ai.input.messages']).toBe(ATTRS['gen_ai.input.messages']);
    });
});
