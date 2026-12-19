// traceTree.test.tsx —— 「debug」页签的 span 树建树规则（纯函数）。
//
// 2026-12-19 用户：「有没有可能直接搞个事件树？再加一页 tab 在「执行」旁边『debug』，
// 按 trace 来组织一下？比如一个轮次包含多个步骤工具思考啥的，image 工具又包含一个 ai 请求，
// 这样能做到吗？按 trace 的 span 树形式展开？」
//
// 判据：
//   D1 一条 trace 一棵树：`diy2.turn` → `diy2.step` → `diy2.llm.request` / `diy2.tool.<名>`
//   D2 `diy2.tool.read_image` 下挂 `diy2.vision.request`（看图的那次 AI 请求）
//   D3 父 span 不在这一批（窗口截断）→ 节点升为根，不丢
//   D4 trace 之间最新的一轮排最前；同一父下按发生时刻升序

import { describe, expect, it } from 'vitest';

import {
    buildTraceForest,
    buildTreeRows,
    injectDbVisionRequests,
    rowOfSpan,
    spanSummaryOf,
    spanTitleOf,
} from '../src/components/TraceTree';
import type { RecentSpan, TurnRequestView } from '../src/components/TraceLedger';

function span(
    partial: Partial<RecentSpan> & { name: string; span_id: string; seq: number },
): RecentSpan {
    return {
        trace_id: 'trace-a',
        at: '2026-12-19T10:00:00.000+08:00',
        attrs: {},
        ...partial,
    } as RecentSpan;
}

describe('D1 一条 trace 一棵树（turn → step → llm / tool）', () => {
    it('turn 是根，step 在 turn 下，llm 与 tool 在 step 下', () => {
        const spans: RecentSpan[] = [
            span({ name: 'diy2.turn', span_id: 't', seq: 1, attrs: { 'diy2.turn.id': 'turn-1' } }),
            span({ name: 'diy2.step', span_id: 's0', parent_id: 't', seq: 2, attrs: { 'diy2.step.number': 0 } }),
            span({ name: 'diy2.llm.request', span_id: 'l0', parent_id: 's0', seq: 3 }),
            span({ name: 'diy2.tool.run_code', span_id: 'x0', parent_id: 's0', seq: 4 }),
        ];
        const forest = buildTraceForest(spans);
        expect(forest).toHaveLength(1);
        const root = forest[0]!.roots[0]!;
        expect(root.span.name).toBe('diy2.turn');
        expect(forest[0]!.turnId).toBe('turn-1');
        expect(root.children).toHaveLength(1);
        const step = root.children[0]!;
        expect(step.span.name).toBe('diy2.step');
        expect(step.children.map((c) => c.span.span_id)).toEqual(['l0', 'x0']);
    });

    it('标题说人话：step 写步号、tool 写工具名', () => {
        expect(spanTitleOf(span({ name: 'diy2.turn', span_id: 'a', seq: 1 }))).toBe('轮次');
        expect(spanTitleOf(span({ name: 'diy2.step', span_id: 'a', seq: 1, attrs: { 'diy2.step.number': 2 } }))).toBe(
            '步骤 2',
        );
        expect(spanTitleOf(span({ name: 'diy2.llm.request', span_id: 'a', seq: 1 }))).toBe('模型请求');
        expect(spanTitleOf(span({ name: 'diy2.tool.read_image', span_id: 'a', seq: 1 }))).toBe('工具 · read_image');
        expect(spanTitleOf(span({ name: 'diy2.vision.request', span_id: 'a', seq: 1 }))).toBe('看图请求');
    });
});

describe('D2 read_image 工具下挂视觉请求', () => {
    it('diy2.vision.request 的父是 diy2.tool.read_image', () => {
        const spans: RecentSpan[] = [
            span({ name: 'diy2.turn', span_id: 't', seq: 1 }),
            span({ name: 'diy2.step', span_id: 's0', parent_id: 't', seq: 2, attrs: { 'diy2.step.number': 0 } }),
            span({ name: 'diy2.tool.read_image', span_id: 'ri', parent_id: 's0', seq: 3 }),
            span({
                name: 'diy2.vision.request',
                span_id: 'v',
                parent_id: 'ri',
                seq: 4,
                attrs: { 'gen_ai.request.model': 'vision-1', 'gen_ai.usage.input_tokens': 1200 },
            }),
        ];
        const root = buildTraceForest(spans)[0]!.roots[0]!;
        const step = root.children[0]!;
        const readImage = step.children[0]!;
        expect(readImage.span.name).toBe('diy2.tool.read_image');
        expect(readImage.children.map((c) => c.span.name)).toEqual(['diy2.vision.request']);
        expect(spanSummaryOf(readImage.children[0]!.span)).toContain('vision-1');
        expect(spanSummaryOf(readImage.children[0]!.span)).toContain('tok 1200/0');
    });
});

describe('D3 父不在这一批（窗口截断）→ 升为根，不丢', () => {
    it('孤儿 step 仍是根节点之一', () => {
        const spans: RecentSpan[] = [
            span({ name: 'diy2.step', span_id: 's0', parent_id: 'missing', seq: 2 }),
            span({ name: 'diy2.llm.request', span_id: 'l0', parent_id: 's0', seq: 3 }),
        ];
        const forest = buildTraceForest(spans);
        expect(forest).toHaveLength(1);
        expect(forest[0]!.roots).toHaveLength(1);
        expect(forest[0]!.roots[0]!.span.span_id).toBe('s0');
        expect(forest[0]!.roots[0]!.children[0]!.span.span_id).toBe('l0');
    });

    it('自指 / 环不会死循环', () => {
        const spans: RecentSpan[] = [
            span({ name: 'diy2.turn', span_id: 'a', parent_id: 'a', seq: 1 }),
            span({ name: 'diy2.step', span_id: 'b', parent_id: 'c', seq: 2 }),
            span({ name: 'diy2.step', span_id: 'c', parent_id: 'b', seq: 3 }),
        ];
        const forest = buildTraceForest(spans);
        expect(forest[0]!.roots.length).toBeGreaterThanOrEqual(1);
    });
});

describe('D4 顺序：最新 trace 在前，子节点按时刻升序', () => {
    it('两条 trace 按开始时刻倒序', () => {
        const spans: RecentSpan[] = [
            span({ name: 'diy2.turn', span_id: 'old', trace_id: 'tr-old', seq: 1, at: '2026-12-19T09:00:00.000+08:00' }),
            span({ name: 'diy2.turn', span_id: 'new', trace_id: 'tr-new', seq: 2, at: '2026-12-19T10:00:00.000+08:00' }),
        ];
        expect(buildTraceForest(spans).map((g) => g.traceId)).toEqual(['tr-new', 'tr-old']);
    });

    it('同父下的子节点按 at 升序（不是 seq）', () => {
        const spans: RecentSpan[] = [
            span({ name: 'diy2.turn', span_id: 't', seq: 1 }),
            span({ name: 'diy2.tool.b', span_id: 'b', parent_id: 't', seq: 5, at: '2026-12-19T10:00:01.000+08:00' }),
            span({ name: 'diy2.tool.a', span_id: 'a', parent_id: 't', seq: 4, at: '2026-12-19T10:00:02.000+08:00' }),
        ];
        const root = buildTraceForest(spans)[0]!.roots[0]!;
        expect(root.children.map((c) => c.span.span_id)).toEqual(['b', 'a']);
    });
});

describe('E 树表行（2026-12-19 第二版：把执行的字段放进 debug，可点开详情，不排序）', () => {
    const sample: RecentSpan[] = [
        span({
            name: 'diy2.turn',
            span_id: 't',
            seq: 1,
            at: '2026-12-19T10:00:00.000+08:00',
            duration_ms: 9000,
            attrs: { 'diy2.turn.id': 'turn-1', 'diy2.model.key': 'a@p/m' },
        }),
        span({
            name: 'diy2.step',
            span_id: 's0',
            parent_id: 't',
            seq: 2,
            at: '2026-12-19T10:00:01.000+08:00',
            duration_ms: 2000,
            attrs: { 'diy2.step.number': 0 },
        }),
        span({
            name: 'diy2.llm.request',
            span_id: 'l0',
            parent_id: 's0',
            seq: 3,
            at: '2026-12-19T10:00:01.100+08:00',
            duration_ms: 800,
            attrs: {
                'gen_ai.request.model': 'deepseek',
                'gen_ai.usage.input_tokens': 100,
                'gen_ai.usage.output_tokens': 20,
                'gen_ai.usage.cost': 0.002,
            },
        }),
        span({
            name: 'diy2.tool.read_image',
            span_id: 'ri',
            parent_id: 's0',
            seq: 4,
            at: '2026-12-19T10:00:02.000+08:00',
            duration_ms: 1200,
            attrs: {
                'gen_ai.tool.name': 'read_image',
                'diy2.tool.brief': '看截图',
                'langfuse.observation.input': JSON.stringify({ description: '看截图' }),
            },
        }),
        span({
            name: 'diy2.vision.request',
            span_id: 'v',
            parent_id: 'ri',
            seq: 5,
            at: '2026-12-19T10:00:02.100+08:00',
            duration_ms: 1000,
            attrs: {
                'gen_ai.request.model': 'vision-1',
                'gen_ai.usage.input_tokens': 500,
                'gen_ai.usage.output_tokens': 30,
            },
        }),
    ];

    it('前序展开，带层级 / 轮号 / 步号（步号 = step.number + 1，与执行表同一套）', () => {
        const rows = buildTreeRows(buildTraceForest(sample), new Set());
        expect(rows.map((r) => r.spanId)).toEqual(['t', 's0', 'l0', 'ri', 'v']);
        expect(rows.map((r) => r.depth)).toEqual([0, 1, 2, 2, 3]);
        expect(rows.every((r) => r.entry.turnNumber === 1)).toBe(true);
        expect(rows[0]!.entry.turnDurationMs).toBe(9000);
        // 轮头还没有步号；进入 step 0 后 = 1（执行表里第 1 次模型请求也是步 1）
        expect(rows[0]!.entry.stepNumber).toBeUndefined();
        expect(rows[2]!.entry.stepNumber).toBe(1);
        expect(rows[0]!.hasChildren).toBe(true);
        expect(rows[3]!.hasChildren).toBe(true);
        expect(rows[4]!.hasChildren).toBe(false);
    });

    it('行里的字段与执行表同源：模型请求带 tok / 花费 / requestIndex，工具带 brief，vision 带 tok', () => {
        const rows = buildTreeRows(buildTraceForest(sample), new Set());
        const llm = rows.find((r) => r.spanId === 'l0')!.entry.row;
        expect(llm.kind).toBe('request');
        expect(llm.subtitle).toBe('deepseek');
        expect(llm.requestIndex).toBe(1);
        expect(llm.metrics.find((m) => m.key === 'tok')?.text).toBe('100→20');
        expect(llm.metrics.find((m) => m.key === 'cost')?.text).toBe('$0.00200');
        const tool = rows.find((r) => r.spanId === 'ri')!.entry.row;
        expect(tool.kind).toBe('tool');
        expect(tool.subtitle).toBe('看截图');
        const vision = rows.find((r) => r.spanId === 'v')!.entry.row;
        expect(vision.kind).toBe('vision');
        expect(vision.title).toBe('看图请求');
        expect(vision.metrics.find((m) => m.key === 'tok')?.text).toBe('500→30');
    });

    it('折叠某个节点只藏它的后代，其它行不动', () => {
        const forest = buildTraceForest(sample);
        const key = `${forest[0]!.traceId}#s0`;
        const rows = buildTreeRows(forest, new Set([key]));
        expect(rows.map((r) => r.spanId)).toEqual(['t', 's0']);
    });

    it('rowOfSpan 对未知 span 也有兜底行（不丢节点）', () => {
        const row = rowOfSpan(span({ name: 'diy2.mystery', span_id: 'x', seq: 9 }));
        expect(row.title).toBe('diy2.mystery');
        expect(row.kind).toBe('turn');
    });
});

describe('F 旧数据的看图请求（没有 span，只存 DB 行）补进树', () => {
    const visionRequest: TurnRequestView = {
        id: 3,
        chatId: 'chat-1',
        botId: 'bot-1',
        turn: 4,
        turnId: 'turn-1',
        step: 0,
        kind: 'vision',
        modelKey: 'v@m/vision',
        inputTokens: 383,
        outputTokens: 1145,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        cost: 0.00074445,
        durationMs: null,
        status: null,
        finishReason: null,
        at: Date.parse('2026-12-19T10:52:05.438+08:00'),
    };
    const baseSpans: RecentSpan[] = [
        span({ name: 'diy2.turn', span_id: 't', seq: 1, attrs: { 'diy2.turn.id': 'turn-1' } }),
        span({ name: 'diy2.step', span_id: 's0', parent_id: 't', seq: 2, attrs: { 'diy2.step.number': 0 } }),
        span({
            name: 'diy2.tool.read_image',
            span_id: 'ri',
            parent_id: 's0',
            seq: 3,
            at: '2026-12-19T10:52:01.000+08:00',
            attrs: { 'gen_ai.tool.name': 'read_image' },
        }),
    ];

    it('没有 diy2.vision.request span → 从 DB vision 行合成一行挂在 read_image 下', () => {
        const forest = buildTraceForest(baseSpans);
        const merged = injectDbVisionRequests(forest, [visionRequest]);
        const rows = buildTreeRows(merged, new Set());
        const vision = rows.find((r) => r.entry.row.kind === 'vision');
        expect(vision).toBeDefined();
        expect(vision!.entry.row.title).toBe('看图请求');
        expect(vision!.entry.row.metrics.find((m) => m.key === 'tok')?.text).toBe('383→1145');
        expect(vision!.entry.row.metrics.find((m) => m.key === 'cost')?.text).toBe('$0.00074');
        // 挂在 read_image 工具下（depth = 3）
        expect(vision!.depth).toBe(3);
        expect(vision!.spanId).toBe('db-vision-3');
        // 原 forest 不被改（纯函数）
        expect(buildTreeRows(forest, new Set()).some((r) => r.entry.row.kind === 'vision')).toBe(false);
    });

    it('已有 diy2.vision.request span 的轮不再注入（不重复）', () => {
        const withSpan = [
            ...baseSpans,
            span({ name: 'diy2.tool.read_image', span_id: 'ri', seq: 3 }),
        ];
        const spans = [
            ...baseSpans,
            span({
                name: 'diy2.vision.request',
                span_id: 'v',
                parent_id: 'ri',
                seq: 4,
                attrs: { 'gen_ai.request.model': 'vision-1' },
            }),
        ];
        void withSpan;
        const merged = injectDbVisionRequests(buildTraceForest(spans), [visionRequest]);
        const rows = buildTreeRows(merged, new Set());
        expect(rows.filter((r) => r.entry.row.kind === 'vision')).toHaveLength(1);
        expect(rows.find((r) => r.entry.row.kind === 'vision')!.spanId).toBe('v');
    });
});
