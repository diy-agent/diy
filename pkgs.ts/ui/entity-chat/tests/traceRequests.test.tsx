// traceRequests.test.tsx —— 执行视图「模型请求」行改读 agent_turn_requests（#17 后续）。
import { describe, expect, it } from 'vitest';

import {
    buildLedger,
    type RecentSpan,
    type TurnRequestView,
} from '../src/components/TraceLedger';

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

describe('buildLedger：请求行以 DB 请求账为主、trace span 补详情', () => {
    it('DB 行给 tok/花费/耗时/结束原因；span 补 system 体量、ttfb 与增量徽标', () => {
        const spans = [
            span({ name: 'diy2.turn', at: '2026-12-17T09:59:59.000+08:00', duration_ms: 5000 }),
            span({
                name: 'diy2.llm.request',
                at: '2026-12-17T10:00:00.000+08:00',
                duration_ms: 999,
                attrs: {
                    'diy2.turn.id': 't1',
                    'diy2.request.system_bytes': 2048,
                    'diy2.request.messages_count': 3,
                    'diy2.llm.ttfb_ms': 120,
                },
            }),
        ];
        const turns = buildLedger(spans, undefined, undefined, [request()]);
        expect(turns).toHaveLength(1);
        const row = turns[0]!.rows.find((item) => item.kind === 'request')!;
        expect(row.subtitle).toBe('db/model');
        expect(row.durationMs).toBe(1200); // DB 值优先于 span 的 999
        expect(row.requestIndex).toBe(1);
        expect(row.attrs['diy2.request.system_bytes']).toBe(2048);
        expect(row.metrics).toEqual(
            expect.arrayContaining([
                { key: 'tok', text: '1000→50' },
                { key: 'cost', text: '$0.010' },
                { key: 'ttfb', text: '120ms' },
                { key: 'sys', text: '2.0KB' },
                { key: '条数', text: '3' },
                { key: '结束', text: 'stop' },
            ]),
        );
        expect(row.deltaBadge).toBe('初始请求 · system 2.0KB · 3 条输入');
        // span 存在时不能把同一个请求再画一遍
        expect(turns[0]!.rows.filter((item) => item.kind === 'request')).toHaveLength(1);
    });

    it('没有 span 的历史/已轮转轮次：光靠 DB 请求账也画得出整轮', () => {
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
        const [main, vision] = turns[0]!.rows.filter(
            (item) => item.kind === 'request' || item.kind === 'vision',
        );
        expect(main?.metrics).toContainEqual({ key: 'tok', text: '1000→50' });
        // 看图请求单独一类（不冒充「模型请求」），没有模型名就不给副标题
        expect(vision?.kind).toBe('vision');
        expect(vision?.title).toBe('看图请求');
        expect(vision?.subtitle).toBeUndefined();
        expect(vision?.requestIndex).toBeUndefined();
        expect(vision?.failed).toBe(true);
        expect(vision?.metrics).toContainEqual({ key: '结束', text: 'error' });
        // 没有 span 时 tok 两列从 DB 行补进 attrs（表格列直读 attrs）
        expect(vision?.attrs['gen_ai.usage.input_tokens']).toBe(7);
        expect(vision?.attrs['gen_ai.usage.output_tokens']).toBe(1);
        expect(turns[0]?.durationMs).toBe(2200); // 第一条到第二条结束
        expect(turns[0]?.failed).toBe(true);
    });

    it('vision 辅助请求不占序号：主请求序号 1..N（与 inspect / 内容仓 seq 对齐）', () => {
        const spans = [
            span({
                name: 'diy2.llm.request',
                at: '2026-12-17T10:00:00.000+08:00',
                attrs: { 'diy2.request.system_bytes': 100 },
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
        // span 只配给主请求（第三条主请求拿到第二个 span 的 system_bytes，不是 vision 行那一条）
        expect(rows[2]!.attrs['diy2.request.system_bytes']).toBe(200);
        expect(rows[2]!.deltaBadge).toContain('system');
    });

    it('DB 没有该轮的请求行时回退 span 请求行（老轮次兼容）', () => {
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
