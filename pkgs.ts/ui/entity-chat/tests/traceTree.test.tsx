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

import { buildTraceForest, spanSummaryOf, spanTitleOf } from '../src/components/TraceTree';
import type { RecentSpan } from '../src/components/TraceLedger';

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
        expect(spanTitleOf(span({ name: 'diy2.vision.request', span_id: 'a', seq: 1 }))).toBe('视觉请求');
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
