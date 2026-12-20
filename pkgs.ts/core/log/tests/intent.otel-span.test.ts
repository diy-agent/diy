// intent.otel-span.test.ts —— `FileSpanExporter` 的落盘契约（2026-12-06 补）。
//
// 为什么以前没有这份测试（这是真事故的形状）：span 导出器一直只被当作「写 jsonl 的管道」，
// 没人测过「一条带正文的 span 到底能不能完整落下来」。结果两个默认值合起来静默吃数据：
//   · `DEFAULT_MAX_ATTRS_BYTES = 2048` —— 假设「attrs 就是几个短键值」；
//   · `MAX_RECORD_BYTES = 16 KB` —— 单行兜底。
// 观测正文（`gen_ai.input.messages`，上游预算 8 KB）一落地就同时撞上两条：attrs 超 2048
// ⇒ 整块换成 `{truncated:true}` ⇒ **埋点做了、文件里没有**，且没有任何测试会红。
//
// 判据（每条都对应一个具体会静默坏掉的地方）：
//   S1 带正文的 span 完整落盘（正文真的在 attrs 里，不是 truncated 标记）
//   S2 attrs 预算**可配置**，且默认值容得下上游正文预算
//   S3 真的超了才截断，且截断标记带原字节数（读的人知道丢了多少）
//   S4 单行外壳不因正文变大而崩（trace 三件套 / 名字 / 时长都在）
//   S5 父子与状态照旧（回归：别为了放大预算把结构写出问题）
//
// 真文件系统（临时目录），不 mock fs —— 这层要验的就是落盘行为本身。

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileSpanExporter } from '../src/file-span-exporter.js';
import type { ExportedSpan } from '../src/file-span-exporter.js';
import { localISOString } from '@diy-agent/time';

let dir: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'diy-span-'));
});

afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

/** 造一条已结束的 span（结构化兼容 OTel 的 ReadableSpan） */
function spanOf(opts: {
    name?: string;
    attrs?: Record<string, unknown>;
    parent?: string;
    status?: number;
}): ExportedSpan {
    return {
        name: opts.name ?? 'diy2.llm.request',
        spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }),
        ...(opts.parent === undefined ? {} : { parentSpanContext: { traceId: 'a'.repeat(32), spanId: opts.parent } }),
        startTime: [Math.floor(Date.now() / 1000), 0] as const,
        duration: [0, 1_000_000] as const,
        ...(opts.status === undefined ? {} : { status: { code: opts.status } }),
        ...(opts.attrs === undefined ? {} : { attributes: opts.attrs }),
    };
}

/** 导出并读回落盘的 entry 列表 */
async function exportAndRead(
    exporter: FileSpanExporter,
    spans: readonly ExportedSpan[],
): Promise<Record<string, unknown>[]> {
    await new Promise<void>((resolve, reject) => {
        exporter.export(spans, (result) => {
            if (result.code === 0) resolve();
            else reject(result.error ?? new Error('export failed'));
        });
    });
    const day = localISOString(new Date()).slice(0, 10);
    const raw = await readFile(join(dir, `${day}.jsonl`), 'utf8');
    return raw
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe('S1 带正文的 span 完整落盘', () => {
    it('gen_ai.input.messages 真的在 attrs 里（不是 truncated 标记）', async () => {
        const body = JSON.stringify([
            { role: 'user', parts: [{ type: 'text', content: '中'.repeat(2000) }] }, // 约 6 KB
        ]);
        const exporter = new FileSpanExporter({ dir });
        const entries = await exportAndRead(exporter, [
            spanOf({
                attrs: {
                    'gen_ai.operation.name': 'chat',
                    'gen_ai.input.messages': body,
                    'diy2.request.bytes': 19_200,
                },
            }),
        ]);
        await exporter.shutdown();

        const attrs = entries[0]?.['attrs'] as Record<string, unknown>;
        expect(attrs).not.toMatchObject({ truncated: true });
        expect(attrs['gen_ai.input.messages']).toBe(body);
        expect(attrs['diy2.request.bytes']).toBe(19_200);
    });

    it('默认预算容得下上游正文预算（8 KB）—— 这条锁两个默认值不许再对不上', async () => {
        // 上游 `llm-content.ts` 的 DEFAULT_MAX_BYTES = 8 * 1024；这里造一条刚好那个量级的
        const body = 'x'.repeat(8 * 1024);
        const exporter = new FileSpanExporter({ dir });
        const entries = await exportAndRead(exporter, [spanOf({ attrs: { 'gen_ai.input.messages': body } })]);
        await exporter.shutdown();

        const attrs = entries[0]?.['attrs'] as Record<string, unknown>;
        expect(attrs['gen_ai.input.messages']).toBe(body);
        expect(Buffer.byteLength(String(attrs['gen_ai.input.messages']), 'utf8')).toBe(8 * 1024);
    });
});

describe('S2 attrs 预算可配置', () => {
    it('显式给小预算就小预算（真超了就截）', async () => {
        const exporter = new FileSpanExporter({ dir, maxDataBytes: 200 });
        const entries = await exportAndRead(exporter, [spanOf({ attrs: { payload: 'x'.repeat(5000) } })]);
        await exporter.shutdown();

        expect(entries[0]?.['attrs']).toMatchObject({ truncated: true });
    });

    it('显式给大预算就容得下更大正文（单值上限 = 预算的一半）', async () => {
        const exporter = new FileSpanExporter({ dir, maxDataBytes: 64 * 1024 });
        // 单字符串上限是预算的一半（32768）：剩下的留给别的键，不让一个键吃掉整块
        const body = 'y'.repeat(30 * 1024);
        const entries = await exportAndRead(exporter, [spanOf({ attrs: { 'gen_ai.input.messages': body } })]);
        await exporter.shutdown();

        const attrs = entries[0]?.['attrs'] as Record<string, unknown>;
        expect(attrs['gen_ai.input.messages']).toBe(body);
    });

    it('单个键不许吃掉整块预算（超过一半就砍）', async () => {
        const exporter = new FileSpanExporter({ dir, maxDataBytes: 8 * 1024 });
        const body = 'z'.repeat(20 * 1024); // 远超预算一半（4 KB）
        const entries = await exportAndRead(exporter, [spanOf({ attrs: { 'gen_ai.input.messages': body } })]);
        await exporter.shutdown();

        const attrs = (entries[0]?.['attrs'] ?? {}) as Record<string, unknown>;
        const kept = String(attrs['gen_ai.input.messages']);
        expect(kept.length).toBeLessThan(body.length);
        // 砍了就要说出来（不能让人以为是全文）
        expect(kept).toContain('chars)');
    });
});

describe('S3 超限的截断标记要能看出丢了多少', () => {
    it('truncated 标记带原字节数', async () => {
        const exporter = new FileSpanExporter({ dir, maxDataBytes: 200 });
        const entries = await exportAndRead(exporter, [spanOf({ attrs: { payload: 'x'.repeat(5000) } })]);
        await exporter.shutdown();

        const attrs = entries[0]?.['attrs'] as Record<string, unknown>;
        expect(attrs['truncated']).toBe(true);
        expect(Number(attrs['bytes'])).toBeGreaterThan(5000);
    });
});

describe('S4 外壳字段照旧', () => {
    it('trace 三件套 / 名字 / 时长 / 状态都在（放大预算没写坏结构）', async () => {
        const exporter = new FileSpanExporter({ dir });
        const entries = await exportAndRead(exporter, [
            spanOf({ name: 'diy2.step', parent: 'c'.repeat(16), status: 1, attrs: { k: 'v' } }),
        ]);
        await exporter.shutdown();

        const entry = entries[0]!;
        expect(entry['trace_id']).toBe('a'.repeat(32));
        expect(entry['span_id']).toBe('b'.repeat(16));
        expect(entry['parent_id']).toBe('c'.repeat(16));
        expect(entry['name']).toBe('diy2.step');
        expect(entry['status']).toBe('ok');
        expect(typeof entry['duration_ms']).toBe('number');
        expect(typeof entry['at']).toBe('string');
    });

    it('没有 attrs 时不写这个字段（别塞一个空对象）', async () => {
        const exporter = new FileSpanExporter({ dir });
        const entries = await exportAndRead(exporter, [spanOf({})]);
        await exporter.shutdown();

        expect(entries[0]).not.toHaveProperty('attrs');
    });
});

describe('S5 大正文不把整行搞崩', () => {
    it('正文在预算内时，整行仍是合法 JSON 且能解析回来', async () => {
        const exporter = new FileSpanExporter({ dir });
        const body = JSON.stringify([{ role: 'user', parts: [{ type: 'text', content: '中'.repeat(2500) }] }]);
        const entries = await exportAndRead(exporter, [spanOf({ attrs: { 'gen_ai.input.messages': body } })]);
        await exporter.shutdown();

        // 能 JSON.parse 回来（readFile + split 已经做了一次）；再确认正文没被腰斩
        const attrs = entries[0]?.['attrs'] as Record<string, unknown>;
        expect(JSON.parse(String(attrs['gen_ai.input.messages']))).toHaveLength(1);
    });
});
