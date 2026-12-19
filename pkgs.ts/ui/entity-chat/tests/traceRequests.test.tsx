// traceRequests.test.tsx —— 执行视图「请求」行的数据口径。
//
// 2026-12-19 口径 A（用户裁：外部 trace 拥有数据）：
//   · 结构/请求行**主读 span**（含 `diy2.vision.request`）—— span 是唯一结构真源，
//     外部 trace 分析系统（Langfuse / Jaeger）看的就是同一份；
//   · DB `agent_turn_requests` 只做持久花费账本 / 无 span 的旧轮兜底；
//   · 有 span 请求的轮不再拿 DB 行反画（不覆盖 span、不重复、不把缺失的旧 vision 补出来）。
import { describe, expect, it } from 'vitest';

import { buildLedger, type RecentSpan, type TurnRequestView } from '../src/components/TraceLedger';

const span = (overrides: Partial<RecentSpan> & { name: string; at: string }): RecentSpan => ({
    trace_id: 'a'.repeat(32),
    span_id: 's-1',
    seq: 1,
    ...overrides,
    attrs: { 'diy2.turn.id': 't1', ...(overrides.attrs ?? {}) },
});

const request = (overrides: Partial<TurnRequestView> = {}): TurnRequestView => ({
    id: 1,
    chatId: 'task-a',
    botId: 'bot-a',
    turn: 1,
    turnId: 't1',
    step: 0,
    kind: 'main',
    modelKey: 'db/model',
    inputTokens: 1000,
    outputTokens: 50,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    cost: 0.01,
    durationMs: 1200,
    status: 'ok',
    finishReason: 'stop',
    at: Date.parse('2026-12-17T10:00:00.000+08:00'),
    ...overrides,
});

describe('buildLedger：口径 A —— span 主读（含 vision span），DB 只兜底无 span 的旧轮', () => {
    it('有 span 请求时以 span 成行（tok / 花费 / 耗时 / 结束原因都在 span 上）；DB 行不重复画', () => {
        const spans = [
            span({ name: 'diy2.turn', at: '2026-12-17T09:59:59.000+08:00', duration_ms: 5000 }),
            span({
                name: 'diy2.llm.request',
                at: '2026-12-17T10:00:00.000+08:00',
                duration_ms: 999,
                attrs: {
                    'gen_ai.request.model': 'span/model',
                    'gen_ai.usage.input_tokens': 1000,
                    'gen_ai.usage.output_tokens': 50,
                    'gen_ai.usage.cost': 0.02,
                    'diy2.llm.finish_reason': 'stop',
                    'diy2.request.system_bytes': 2048,
                    'diy2.request.messages_count': 3,
                    'diy2.llm.ttfb_ms': 120,
                },
            }),
        ];
        const turns = buildLedger(spans, undefined, undefined, [request()]);
        expect(turns).toHaveLength(1);
        const row = turns[0]!.rows.find((item) => item.kind === 'request')!;
        expect(row.subtitle).toBe('span/model');
        expect(row.durationMs).toBe(999);
        expect(row.requestIndex).toBe(1);
        expect(row.metrics).toEqual(
            expect.arrayContaining([
                { key: 'tok', text: '1000→50' },
                { key: 'cost', text: '$0.020' },
                { key: 'ttfb', text: '120ms' },
                { key: 'sys', text: '2.0KB' },
                { key: '条数', text: '3' },
                { key: '结束', text: 'stop' },
            ]),
        );
        expect(row.deltaBadge).toBe('初始请求 · system 2.0KB · 3 条输入');
        // span 存在时不能把同一个请求再画一遍（也不被 DB 值覆盖：耗时是 span 的 999 而非 DB 的 1200）
        expect(turns[0]!.rows.filter((item) => item.kind === 'request')).toHaveLength(1);
    });

    it('没有 span 的历史/已轮转轮次：光靠 DB 请求账也画得出整轮（含 vision 行）', () => {
        const turns = buildLedger(
            [],
            undefined,
            undefined,
            [
                request({ id: 1, at: Date.parse('2026-12-17T10:00:00.000+08:00'), durationMs: 800 }),
                request({
                    id: 2,
                    step: 1,
                    kind: 'vision',
                    modelKey: null,
                    inputTokens: 7,
                    outputTokens: 1,
                    cost: null,
                    durationMs: 200,
                    status: 'error',
                    finishReason: 'error',
                    at: Date.parse('2026-12-17T10:00:02.000+08:00'),
                }),
            ],
        );
        expect(turns).toHaveLength(1);
        const [main, vision] = turns[0]!.rows.filter((item) => item.kind === 'request' || item.kind === 'vision');
        expect(main?.metrics).toContainEqual({ key: 'tok', text: '1000→50' });
        expect(vision?.kind).toBe('vision');
        expect(vision?.title).toBe('看图请求');
        expect(vision?.subtitle).toBeUndefined();
        expect(vision?.requestIndex).toBeUndefined();
        expect(vision?.failed).toBe(true);
        expect(vision?.metrics).toContainEqual({ key: '结束', text: 'error' });
        expect(vision?.attrs['gen_ai.usage.input_tokens']).toBe(7);
        expect(turns[0]?.durationMs).toBe(2200);
        expect(turns[0]?.failed).toBe(true);
    });

    it('vision span 不占主请求序号（主请求 1..N，与 inspect / 内容仓 seq 对齐）', () => {
        const spans = [
            span({
                name: 'diy2.llm.request',
                at: '2026-12-17T10:00:00.000+08:00',
                attrs: { 'diy2.request.system_bytes': 100 },
            }),
            span({
                name: 'diy2.vision.request',
                at: '2026-12-17T10:00:02.000+08:00',
                duration_ms: 500,
                attrs: {
                    'gen_ai.request.model': 'vision-1',
                    'gen_ai.usage.input_tokens': 7,
                    'gen_ai.usage.output_tokens': 1,
                },
            }),
            span({
                name: 'diy2.llm.request',
                at: '2026-12-17T10:00:03.000+08:00',
                attrs: { 'diy2.request.system_bytes': 200 },
            }),
        ];
        const rows = buildLedger(spans, undefined, undefined, [
            request({ id: 1, step: 0, at: Date.parse('2026-12-17T10:00:00.000+08:00') }),
            request({ id: 2, step: 1, kind: 'vision', at: Date.parse('2026-12-17T10:00:02.000+08:00') }),
            request({ id: 3, step: 1, at: Date.parse('2026-12-17T10:00:03.000+08:00') }),
        ])[0]!.rows.filter((item) => item.kind === 'request' || item.kind === 'vision');
        expect(rows.map((row) => row.requestIndex)).toEqual([1, undefined, 2]);
        expect(rows.map((row) => row.kind)).toEqual(['request', 'vision', 'request']);
        const vision = rows[1]!;
        expect(vision.subtitle).toBe('vision-1');
        expect(vision.durationMs).toBe(500);
        expect(vision.metrics).toContainEqual({ key: 'tok', text: '7→1' });
        expect(rows[2]!.attrs['diy2.request.system_bytes']).toBe(200);
        expect(rows[2]!.deltaBadge).toContain('system');
    });

    it('有请求 span 的轮不看 DB：旧轮缺 vision span 时不会拿 DB vision 行补（口径 A，结构只认 span）', () => {
        const spans = [
            span({
                name: 'diy2.llm.request',
                at: '2026-12-17T10:00:00.000+08:00',
                attrs: { 'gen_ai.request.model': 'm', 'gen_ai.usage.input_tokens': 1, 'gen_ai.usage.output_tokens': 1 },
            }),
        ];
        const rows = buildLedger(spans, undefined, undefined, [
            request({ id: 1, kind: 'main' }),
            request({ id: 2, kind: 'vision', at: Date.parse('2026-12-17T10:00:01.000+08:00') }),
        ])[0]!.rows.filter((item) => item.kind === 'request' || item.kind === 'vision');
        expect(rows).toHaveLength(1);
        expect(rows[0]!.kind).toBe('request');
    });

    it('DB 没有该轮的请求行时就用 span 请求行（老轮次 / 新数据兼容）', () => {
        const spans = [
            span({
                name: 'diy2.llm.request',
                at: '2026-12-17T10:00:00.000+08:00',
                attrs: {
                    'diy2.turn.id': 't-old',
                    'gen_ai.request.model': 'old/model',
                    'gen_ai.usage.input_tokens': 10,
                    'gen_ai.usage.output_tokens': 2,
                },
            }),
        ];
        const turns = buildLedger(spans, undefined, undefined, []);
        expect(turns[0]?.rows[0]).toMatchObject({
            kind: 'request',
            subtitle: 'old/model',
            metrics: expect.arrayContaining([{ key: 'tok', text: '10→2' }]),
        });
    });
});
