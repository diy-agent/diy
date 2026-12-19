// TraceTree —— 「debug」页签：按 trace 的 **span 树** 看事件流的**树表**。
//
// 2026-12-19 用户第一版：
//   「既然是按 trace 搞出来的执行事件流，有没有可能直接搞个事件树？再加一页 tab 在「执行」
//    旁边『debug』，按 trace 来组织一下？比如一个轮次包含多个步骤工具思考啥的，image 工具又包含
//    一个 ai 请求，这样能做到吗？按 trace 的 span 树形式展开？」
// 同日第二版（本文件当前形态）：
//   「看样子是可以的，那是否可以把执行里的那些字段和数据也放到 debug 里，让 debug 变成树表，
//    也可以打开一行看详情，因为是树表就不需要排序了，就按原顺序」
//
// 所以：
//   · 表头 / 单元格 / 详情抽屉**与「执行」共用同一份**（`COLUMNS` / `LedgerCells` / `RowDetail`）——
//     列的口径（时刻 / 轮 / 步 / 类型 / 内容 / tok / 轮耗时 / 耗时 / 花费 / 首字 / 体量）不会两页各说一套；
//   · 行按 trace 的**原始父子关系**组织（`parent_id` → 子 span），不提供排序（原顺序）：
//     `diy2.turn` → `diy2.step` → `diy2.llm.request` / `diy2.tool.<名>`，以及
//     `diy2.tool.read_image` 下嵌套的 `diy2.vision.request`（视觉看图模型请求）；
//   · 点一行开右侧抽屉看详情（`RowDetail`：概览 / 分节 / 差异 / 全量 / 体量 / 输出 / 入参 / 结果）。
//
// 数据源与执行同一份：`/api/traces/recent?chat=<chatId>`（内存环 + 落盘兜底），按 `trace_id`
// 分组、`parent_id` 建树。**不做聚合** —— 树的形状就是 trace 自己的形状。

import * as React from 'react';

import {
    Button,
    Sheet,
    SheetContent,
    Table,
    TableBody,
    TableRow,
} from '@diy-agent/ui-shadcn';

import { diy2 as client } from '../store';
import {
    compactColumnWidths,
    compactRowOf,
    DEFAULT_COLUMN_WIDTHS,
    deltaBadgeOf,
    LedgerCells,
    LedgerColgroup,
    LedgerHead,
    nextSelection,
    previousRequestOf,
    requestRowOf,
    RowDetail,
    toolRowOf,
    totalWidthOf,
    usd,
    type ColumnWidths,
    type LedgerEntry,
    type LedgerRow,
    type LedgerTurn,
    type RecentSpan,
    type TurnRequestView,
} from './TraceLedger';

/** 树的节点：一条 span + 它的子节点（按发生时刻排序） */
export interface SpanNode {
    span: RecentSpan;
    children: SpanNode[];
}

/** 一棵树 = 一条 trace（一轮一条 `diy2.turn`） */
export interface TraceTreeGroup {
    traceId: string;
    /** 这一轮的 id（`diy2.turn.id`，从任一带该属性的 span 取） */
    turnId?: string;
    /** 这棵树里最早的 span 时刻（毫秒） */
    at: number;
    /** 树根（正常只有 `diy2.turn` 一个；环截断 / 缺父 span 时可能是多条） */
    roots: SpanNode[];
    spanCount: number;
}

function atOf(span: RecentSpan): number {
    const t = Date.parse(span.at);
    return Number.isNaN(t) ? 0 : t;
}

function str(value: unknown): string | undefined {
    return typeof value === 'string' && value !== '' ? value : undefined;
}

function num(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 把一批 span 按 `trace_id` 分组、按 `parent_id` 建树（纯函数，单测直测）。
 *
 * 边角：
 *   · 同一个 trace 里父 span 不在这一批（内存环 / 落盘窗口截断）→ 该节点升为根，
 *     不丢——「孤儿」比「整棵树消失」可读得多；
 *   · parent_id 指向自己 / 成环（数据损坏）→ 同样当根，递归里带 visited 防死循环；
 *   · 同一 trace 里多条 root 按时刻升序；
 *   · 组的顺序：最新的一轮在最上面（按组内最早时刻倒序）。
 */
export function buildTraceForest(spans: readonly RecentSpan[]): TraceTreeGroup[] {
    const byTrace = new Map<string, RecentSpan[]>();
    for (const span of spans) {
        const key = span.trace_id === '' ? `span:${span.span_id}` : span.trace_id;
        const list = byTrace.get(key);
        if (list === undefined) byTrace.set(key, [span]);
        else list.push(span);
    }

    const groups: TraceTreeGroup[] = [];
    for (const [traceId, list] of byTrace) {
        const ids = new Set(list.map((s) => s.span_id));
        const childrenOf = new Map<string, RecentSpan[]>();
        const roots: RecentSpan[] = [];
        for (const span of list) {
            const parent = span.parent_id;
            // 父不在本组 / 父=自己 / 无 parent ⇒ 根
            if (parent === undefined || parent === '' || parent === span.span_id || !ids.has(parent)) {
                roots.push(span);
                continue;
            }
            const bag = childrenOf.get(parent);
            if (bag === undefined) childrenOf.set(parent, [span]);
            else bag.push(span);
        }
        const order = (a: RecentSpan, b: RecentSpan): number => {
            const diff = atOf(a) - atOf(b);
            return diff !== 0 ? diff : a.seq - b.seq;
        };
        const build = (span: RecentSpan, seen: Set<string>): SpanNode => {
            seen.add(span.span_id);
            const kids = (childrenOf.get(span.span_id) ?? [])
                .filter((child) => !seen.has(child.span_id))
                .sort(order)
                .map((child) => build(child, seen));
            return { span, children: kids };
        };
        const seen = new Set<string>();
        const rootNodes = roots.sort(order).map((root) => build(root, seen));
        const turnId = list.map((s) => str(s.attrs?.['diy2.turn.id'])).find((x) => x !== undefined);
        const at = list.reduce((min, s) => Math.min(min, atOf(s)), Number.POSITIVE_INFINITY);
        groups.push({
            traceId,
            ...(turnId === undefined ? {} : { turnId }),
            at: Number.isFinite(at) ? at : 0,
            roots: rootNodes,
            spanCount: list.length,
        });
    }
    return groups.sort((a, b) => b.at - a.at);
}

/** 深度克隆一棵树的节点（注入合成节点时不改原 forest） */
function cloneNode(node: SpanNode): SpanNode {
    return { span: node.span, children: node.children.map(cloneNode) };
}

function containsVisionSpan(nodes: readonly SpanNode[]): boolean {
    for (const node of nodes) {
        if (node.span.name === 'diy2.vision.request') return true;
        if (containsVisionSpan(node.children)) return true;
    }
    return false;
}

function collectReadImageNodes(nodes: readonly SpanNode[], out: SpanNode[]): void {
    for (const node of nodes) {
        if (node.span.name === 'diy2.tool.read_image') out.push(node);
        collectReadImageNodes(node.children, out);
    }
}

/**
 * 把 DB 里的看图请求（`agent_turn_requests.kind='vision'`）注进树里。
 *
 * 为什么要这一步（2026-12-19 真机，用户：「看图请求呢？」「没有span？」）：
 *   · 看图请求的 span（`diy2.vision.request`）是 **2026-12-19 才加的** —— 当天早些时候的
 *     read_image 调用（如 lab 里 `turn-mxttmkwa`）只有 DB 行，没有 span；
 *   · 「执行」表从 DB 读请求行，所以能看到「看图请求」；debug 树只认 span，就漏了它。
 * 新数据两条都有（span 挂在 `diy2.tool.read_image` 下）→ **已有的轮不注**，不画两行。
 * 旧数据：注到同轮最近的 `diy2.tool.read_image` 节点下（没工具 span 就挂到根，不丢）。
 */
export function injectDbVisionRequests(
    forest: readonly TraceTreeGroup[],
    requests: readonly TurnRequestView[],
): TraceTreeGroup[] {
    const visionRows = requests.filter((request) => request.kind === 'vision');
    if (visionRows.length === 0) return [...forest];
    return forest.map((group) => {
        if (group.turnId === undefined) return group;
        const mine = visionRows.filter((request) => request.turnId === group.turnId);
        if (mine.length === 0) return group;
        if (containsVisionSpan(group.roots)) return group;
        const roots = group.roots.map(cloneNode);
        const readImages: SpanNode[] = [];
        collectReadImageNodes(roots, readImages);
        for (const request of mine) {
            const at = new Date(request.at).toISOString();
            const atMs = request.at;
            // 同轮可能多次 read_image：按时刻最近的挂（同一时刻则先到先得）
            const nearest = readImages.reduce<SpanNode | undefined>((best, candidate) => {
                if (best === undefined) return candidate;
                const bestDiff = Math.abs(Date.parse(best.span.at) - atMs);
                const diff = Math.abs(Date.parse(candidate.span.at) - atMs);
                return diff < bestDiff ? candidate : best;
            }, undefined);
            const parent = nearest ?? roots[0];
            if (parent === undefined) continue;
            const span: RecentSpan = {
                name: 'diy2.vision.request',
                trace_id: group.traceId,
                span_id: `db-vision-${String(request.id)}`,
                parent_id: parent.span.span_id,
                at,
                ...(request.durationMs === null ? {} : { duration_ms: request.durationMs }),
                ...(request.status === 'error' ? { status: 'error' } : {}),
                attrs: {
                    'diy2.turn.id': group.turnId,
                    ...(request.modelKey === null ? {} : { 'gen_ai.request.model': request.modelKey }),
                    ...(request.modelKey === null ? {} : { 'diy2.model.key': request.modelKey }),
                    'gen_ai.usage.input_tokens': request.inputTokens,
                    'gen_ai.usage.output_tokens': request.outputTokens,
                    ...(request.cost === null ? {} : { 'gen_ai.usage.cost': request.cost }),
                    ...(request.finishReason === null ? {} : { 'diy2.llm.finish_reason': request.finishReason }),
                },
                seq: -request.id,
            };
            parent.children.push({ span, children: [] });
            parent.children.sort((a, b) =>
                a.span.at.localeCompare(b.span.at) || a.span.seq - b.span.seq,
            );
        }
        return { ...group, roots, spanCount: group.spanCount + mine.length };
    });
}

/** 一条 span 在树上的标题（树本身的名字，不是行上的「类型」标签） */
export function spanTitleOf(span: RecentSpan): string {
    const name = span.name;
    if (name === 'diy2.turn') return '轮次';
    if (name === 'diy2.step') {
        const n = num(span.attrs?.['diy2.step.number']);
        return n === undefined ? '步骤' : `步骤 ${String(n)}`;
    }
    if (name === 'diy2.llm.request') return '模型请求';
    if (name === 'diy2.vision.request') return '看图请求';
    if (name === 'diy2.compact') return '压缩';
    if (name.startsWith('diy2.tool.')) return `工具 · ${name.slice('diy2.tool.'.length)}`;
    return name;
}

/** 一行右侧的摘要（旧版树用；单测钉着它：模型名 / 工具 brief / tok） */
export function spanSummaryOf(span: RecentSpan): string {
    const attrs = span.attrs ?? {};
    const bits: string[] = [];
    const model = str(attrs['diy2.llm.model']) ?? str(attrs['gen_ai.request.model']);
    if ((span.name === 'diy2.llm.request' || span.name === 'diy2.vision.request') && model !== undefined) {
        bits.push(model);
    }
    if (span.name === 'diy2.turn') {
        const modelKey = str(attrs['diy2.model.key']);
        if (modelKey !== undefined) bits.push(modelKey);
    }
    if (span.name.startsWith('diy2.tool.')) {
        const brief = str(attrs['diy2.tool.brief']);
        if (brief !== undefined) bits.push(brief);
    }
    if (span.name === 'diy2.step') {
        const calls = num(attrs['diy2.step.tool_calls']);
        if (calls !== undefined && calls > 0) bits.push(`工具 ${String(calls)} 次`);
    }
    const inTok = num(attrs['gen_ai.usage.input_tokens']) ?? num(attrs['diy2.llm.input_tokens']);
    const outTok = num(attrs['gen_ai.usage.output_tokens']) ?? num(attrs['diy2.llm.output_tokens']);
    if (inTok !== undefined || outTok !== undefined) {
        bits.push(`tok ${String(inTok ?? 0)}/${String(outTok ?? 0)}`);
    }
    return bits.join(' · ');
}

/** 看图请求（`diy2.vision.request`）→ 一行：和执行表的 vision 行同一套字段（tok / 花费 / 结束原因） */
function visionRowOf(span: RecentSpan): LedgerRow {
    const attrs = span.attrs ?? {};
    const metrics: { key: string; text: string }[] = [];
    const tokensIn = num(attrs['gen_ai.usage.input_tokens']);
    const tokensOut = num(attrs['gen_ai.usage.output_tokens']);
    if (tokensIn !== undefined) metrics.push({ key: 'tok', text: `${String(tokensIn)}→${String(tokensOut ?? 0)}` });
    const cost = usd(attrs['gen_ai.usage.cost']);
    if (cost !== undefined) metrics.push({ key: 'cost', text: cost });
    const finish = str(attrs['diy2.llm.finish_reason']);
    if (finish !== undefined) metrics.push({ key: '结束', text: finish });
    const model = str(attrs['gen_ai.request.model']) ?? str(attrs['diy2.llm.model']);
    return {
        kind: 'vision',
        title: '看图请求',
        ...(model === undefined ? {} : { subtitle: model }),
        at: span.at,
        ...(span.duration_ms === undefined ? {} : { durationMs: span.duration_ms }),
        failed: span.status === 'error',
        metrics,
        attrs,
    };
}

/**
 * 一条 span → 一行账本（字段口径与「执行」共用：requestRowOf / toolRowOf / compactRowOf）。
 *
 * `opts` 里是需要整轮上下文才算得出来的东西（第几次主请求、相对上一步的增量徽标）。
 */
export function rowOfSpan(
    span: RecentSpan,
    opts: { requestIndex?: number; deltaBadge?: string } = {},
): LedgerRow {
    const attrs = span.attrs ?? {};
    if (span.name === 'diy2.llm.request') {
        const row = requestRowOf(span, opts.requestIndex ?? 1);
        if (opts.deltaBadge !== undefined) row.deltaBadge = opts.deltaBadge;
        return row;
    }
    if (span.name.startsWith('diy2.tool.')) return toolRowOf(span);
    if (span.name === 'diy2.compact') return compactRowOf(span);
    if (span.name === 'diy2.vision.request') return visionRowOf(span);
    if (span.name === 'diy2.turn') {
        const modelKey = str(attrs['diy2.model.key']);
        return {
            kind: 'turn',
            title: '轮次',
            ...(modelKey === undefined ? {} : { subtitle: modelKey }),
            at: span.at,
            ...(span.duration_ms === undefined ? {} : { durationMs: span.duration_ms }),
            failed: span.status === 'error',
            metrics: [],
            attrs,
        };
    }
    if (span.name === 'diy2.step') {
        return {
            kind: 'step',
            title: spanTitleOf(span),
            at: span.at,
            ...(span.duration_ms === undefined ? {} : { durationMs: span.duration_ms }),
            failed: span.status === 'error',
            metrics: [],
            attrs,
        };
    }
    return {
        kind: 'turn',
        title: span.name,
        at: span.at,
        ...(span.duration_ms === undefined ? {} : { durationMs: span.duration_ms }),
        failed: span.status === 'error',
        metrics: [],
        attrs,
    };
}

/** 树表里的一行：账本行（复用执行表的 12 列）+ 树的位置（缩进 / 有没有子节点） */
export interface TreeRow {
    /** 稳定键：trace + span（跨折叠不变，选中 / 抽屉都靠它） */
    key: string;
    traceId: string;
    spanId: string;
    entry: LedgerEntry;
    depth: number;
    hasChildren: boolean;
}

/** 一条 trace 内所有 span 按发生顺序排（给 requestIndex / 增量徽标算序号用） */
function orderedSpansOf(group: TraceTreeGroup): RecentSpan[] {
    const all: RecentSpan[] = [];
    const walk = (node: SpanNode): void => {
        all.push(node.span);
        node.children.forEach(walk);
    };
    group.roots.forEach(walk);
    return [...all].sort((a, b) => a.at.localeCompare(b.at) || a.seq - b.seq);
}

/**
 * 森林 → 摊平的行（前序，尊重折叠状态；**不排序** —— 只是把树按原顺序读出来）。
 *
 * 轮号 / 步号与「执行」表同一套编号：轮按时间先后（最老的 = 1），步取最近一层 `diy2.step`
 * 的 `diy2.step.number + 1`（第 0 步 → 步 1）。
 */
export function buildTreeRows(forest: readonly TraceTreeGroup[], collapsedKeys: ReadonlySet<string>): TreeRow[] {
    const rows: TreeRow[] = [];
    forest.forEach((group, groupIndex) => {
        const turnId = group.turnId ?? group.traceId;
        // 森林是「新→旧」，轮号跟执行表一样「最老的 = 1」
        const turnNumber = forest.length - groupIndex;
        const ordered = orderedSpansOf(group);
        const requestIndexById = new Map<string, number>();
        const deltaById = new Map<string, string>();
        let requestIndex = 0;
        let previous: RecentSpan | undefined;
        for (const span of ordered) {
            if (span.name !== 'diy2.llm.request') continue;
            requestIndex += 1;
            requestIndexById.set(span.span_id, requestIndex);
            deltaById.set(span.span_id, deltaBadgeOf(previous, span));
            previous = span;
        }
        const turnSpan = ordered.find((span) => span.name === 'diy2.turn');
        const turnDurationMs = turnSpan?.duration_ms;
        let rowIndex = 0;
        const visit = (node: SpanNode, depth: number, stepNumber: number | undefined): void => {
            const { span } = node;
            let step = stepNumber;
            if (span.name === 'diy2.step') {
                const n = num(span.attrs?.['diy2.step.number']);
                if (n !== undefined) step = n + 1;
            }
            const reqIndex = requestIndexById.get(span.span_id);
            const delta = deltaById.get(span.span_id);
            const row = rowOfSpan(span, {
                ...(reqIndex === undefined ? {} : { requestIndex: reqIndex }),
                ...(delta === undefined ? {} : { deltaBadge: delta }),
            });
            const key = `${group.traceId}#${span.span_id}`;
            const entry: LedgerEntry = {
                turnId,
                turnNumber,
                ...(step === undefined ? {} : { stepNumber: step }),
                ...(turnDurationMs === undefined ? {} : { turnDurationMs }),
                rowIndex,
                row,
            };
            rowIndex += 1;
            rows.push({
                key,
                traceId: group.traceId,
                spanId: span.span_id,
                entry,
                depth,
                hasChildren: node.children.length > 0,
            });
            if (collapsedKeys.has(key)) return;
            for (const child of node.children) visit(child, depth + 1, step);
        };
        for (const root of group.roots) visit(root, 0, undefined);
    });
    return rows;
}

/** 按钮用折叠状态：key 是 `${traceId}#${spanId}`（跨 trace 也不会撞） */
function toggled(current: ReadonlySet<string>, key: string): Set<string> {
    const next = new Set(current);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
}

/** 「debug」页签的本体：按 trace 分组、按 span 父子关系展开的树表 */
export function TraceTree({ chatId }: { chatId: string }): React.JSX.Element {
    const [spans, setSpans] = React.useState<RecentSpan[] | undefined>(undefined);
    /** DB 请求账：只用来给旧轮补「看图请求」（无 span 的那批） */
    const [requests, setRequests] = React.useState<TurnRequestView[] | undefined>(undefined);
    const [failed, setFailed] = React.useState<string | undefined>(undefined);
    const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(() => new Set<string>());
    const [selectedKey, setSelectedKey] = React.useState<string | null>(null);
    /** 列宽：表头拖拽改宽 / 「自动列宽」按内容最小需求收紧（与执行表同一套） */
    const [widths, setWidths] = React.useState<ColumnWidths>(DEFAULT_COLUMN_WIDTHS);
    const setColumnWidth = React.useCallback((id: string, width: number): void => {
        setWidths((current) => ({ ...current, [id]: width }));
    }, []);

    React.useEffect(() => {
        let alive = true;
        const load = async (): Promise<void> => {
            try {
                const res = await fetch(`/api/traces/recent?limit=1000&chat=${encodeURIComponent(chatId)}`, {
                    headers: { accept: 'application/json' },
                });
                if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
                const body = (await res.json()) as {
                    enabled?: boolean;
                    spans?: RecentSpan[];
                };
                if (!alive) return;
                if (body.enabled === false) {
                    setFailed('这条实例没装调用链（观测关着）');
                    return;
                }
                const incoming = body.spans ?? [];
                setSpans((current) => {
                    const bySeq = new Map<number, RecentSpan>();
                    for (const s of current ?? []) bySeq.set(s.seq, s);
                    for (const s of incoming) bySeq.set(s.seq, s);
                    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
                });
                setFailed(undefined);
            } catch (error) {
                if (alive) setFailed(error instanceof Error ? error.message : String(error));
            }
        };
        const loadRequests = async (): Promise<void> => {
            try {
                const res = await fetch(`/api/traces/requests?chat=${encodeURIComponent(chatId)}&limit=500`, {
                    headers: { accept: 'application/json' },
                });
                if (!res.ok) return;
                const body = (await res.json()) as { requests?: TurnRequestView[] };
                if (!alive) return;
                setRequests(body.requests ?? []);
            } catch {
                /* 读不到就不注（新数据有 vision span 就够） */
            }
        };
        void load();
        void loadRequests();
        let timer: ReturnType<typeof setInterval> | undefined;
        const watch = client.watch;
        if (watch === undefined) {
            timer = setInterval(() => {
                void load();
                void loadRequests();
            }, 2000);
            return () => {
                alive = false;
                if (timer !== undefined) clearInterval(timer);
            };
        }
        const off = watch.call(client, chatId, (event) => {
            if (!alive || event.kind !== 'trace') return;
            const span = event.span as RecentSpan;
            setSpans((current) => {
                const bySeq = new Map<number, RecentSpan>();
                for (const s of current ?? []) bySeq.set(s.seq, s);
                bySeq.set(span.seq, span);
                return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
            });
            // 请求 / 轮收尾：DB 请求账可能刚写完（看图请求 / 主请求）—— 稍等一拍刷新
            if (span.name === 'diy2.llm.request' || span.name === 'diy2.turn' || span.name === 'diy2.tool.read_image') {
                setTimeout(() => void loadRequests(), 250);
            }
        });
        return () => {
            alive = false;
            off();
        };
    }, [chatId]);

    const forest = React.useMemo(
        () => injectDbVisionRequests(buildTraceForest(spans ?? []), requests ?? []),
        [spans, requests],
    );
    const rows = React.useMemo(() => buildTreeRows(forest, collapsed), [forest, collapsed]);
    /** 抽屉里「上一步请求」的基线：与执行表同一套（同轮前一次；第 1 次退到上一轮最后一次） */
    const turns = React.useMemo<LedgerTurn[]>(() => {
        const allRows = buildTreeRows(forest, new Set<string>());
        return forest.map((group) => {
            const turnId = group.turnId ?? group.traceId;
            return {
                turnId,
                at: group.at === 0 ? '' : new Date(group.at).toISOString(),
                failed: false,
                rows: allRows.filter((row) => row.entry.turnId === turnId).map((row) => row.entry.row),
            };
        });
    }, [forest]);
    const active = React.useMemo(() => rows.find((row) => row.key === selectedKey), [rows, selectedKey]);
    /** 上一步请求：复用「执行」那份 `previousRequestOf` 的口径 */
    const previousRequest = React.useMemo(
        () =>
            active === undefined ? undefined : previousRequestOf(turns, active.entry.turnId, active.entry.row),
        [turns, active],
    );

    const toggle = React.useCallback((key: string): void => {
        setCollapsed((current) => toggled(current, key));
    }, []);

    /**
     * 抽屉是非模态的（`modal={false}` + 无遮罩）：点面板外就收 —— 于是「点同一行」时
     * pointerdown 先把抽屉关掉，紧接着行上的 click 又把它打开 —— 看上去就是「点两次没反应」。
     * 把那一下吞掉（只吞同一个 key 且在 250ms 内的），换行 / 过一会再点照常开。
     * 用户 2026-12-19：「行点击一下开启详情，再点一下收起详情」—— 与执行表同一个坑（#896）。
     */
    const dismissedRef = React.useRef<{ at: number; key: string | null }>({ at: 0, key: null });
    const open = (key: string): void => {
        const dismissed = dismissedRef.current;
        if (dismissed.key === key && Date.now() - dismissed.at < 250) {
            dismissedRef.current = { at: 0, key: null };
            return;
        }
        setSelectedKey((current) => nextSelection(current, key));
    };
    const close = (): void => {
        dismissedRef.current = { at: Date.now(), key: selectedKey };
        setSelectedKey(null);
    };

    if (failed !== undefined) {
        return <div className="p-6 text-sm text-destructive">{failed}</div>;
    }
    if (spans === undefined) {
        return <div className="p-6 text-sm text-muted-foreground">读取中…</div>;
    }
    if (forest.length === 0) {
        return (
            <div className="mx-auto mt-16 max-w-md text-center text-sm text-muted-foreground">
                这个房间没有 trace span（内存和落盘都查过了）。
            </div>
        );
    }
    return (
        <div className="flex h-full min-h-0 flex-col gap-2 p-3">
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>
                    按 trace 的 span 树组织（{String(forest.length)} 条 trace · {String(spans.length)} 条 span · 原顺序，不排序）
                </span>
                <Button
                    variant="ghost"
                    size="sm"
                    className="ml-auto h-6 px-1.5 text-xs text-muted-foreground"
                    onClick={() => {
                        const maxDepth = rows.reduce((max, row) => Math.max(max, row.depth), 0);
                        setWidths(compactColumnWidths(rows.map((row) => row.entry), { treeIndentPx: maxDepth * 14 }));
                    }}
                    title="按内容的最小需求自动收紧列宽（紧凑模式）"
                >
                    自动列宽
                </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto rounded-md border border-border">
                <Table className="table-fixed" style={{ width: `${String(totalWidthOf(widths))}px` }}>
                    <LedgerColgroup widths={widths} />
                    <LedgerHead widths={widths} onWidthChange={setColumnWidth} />
                    <TableBody>
                        {rows.map((row) => {
                            const selected = row.key === selectedKey;
                            const entry = row.entry;
                            return (
                                <TableRow
                                    key={row.key}
                                    data-state={selected ? 'selected' : undefined}
                                    tabIndex={0}
                                    onClick={() => {
                                        open(row.key);
                                    }}
                                    onKeyDown={(event) => {
                                        if (event.key !== 'Enter' && event.key !== ' ') return;
                                        event.preventDefault();
                                        open(row.key);
                                    }}
                                    className="cursor-pointer text-xs"
                                    title={`${entry.row.title}${entry.row.subtitle === undefined ? '' : ` · ${entry.row.subtitle}`} · ${entry.turnId}`}
                                >
                                    <LedgerCells
                                        entry={entry}
                                        tree={{
                                            depth: row.depth,
                                            hasChildren: row.hasChildren,
                                            collapsed: collapsed.has(row.spanId),
                                            onToggle: () => {
                                                toggle(row.key);
                                            },
                                        }}
                                    />
                                </TableRow>
                            );
                        })}
                    </TableBody>
                </Table>
            </div>
            <Sheet
                open={active !== undefined}
                modal={false}
                onOpenChange={(next) => {
                    if (!next) close();
                }}
            >
                <SheetContent
                    side="right"
                    hideOverlay
                    className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl"
                >
                    {active === undefined ? null : (
                        <RowDetail
                            key={active.key}
                            row={active.entry.row}
                            turnId={active.entry.turnId}
                            previousRequest={previousRequest}
                        />
                    )}
                </SheetContent>
            </Sheet>
        </div>
    );
}
