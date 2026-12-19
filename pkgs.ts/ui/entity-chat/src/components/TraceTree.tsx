// TraceTree —— 「debug」页签：按 trace 的 **span 树** 看事件流（2026-12-19 用户：
//   「既然是按 trace 搞出来的执行事件流，有没有可能直接搞个事件树？再加一页 tab 在「执行」旁边
//    『debug』，按 trace 来组织一下？比如一个轮次包含多个步骤工具思考啥的，image 工具又包含一个
//    ai 请求，这样能做到吗？按 trace 的 span 树形式展开？」）
//
// 与「执行」（TraceLedger）的分工：
//   · 执行 = 一张扁平可排序的账本（按轮分组、一行一个可读步骤）—— 回答「哪一步慢 / 花了多少」；
//   · debug = 同一份 span 的**原始父子关系**（parent_id → 子 span）—— 回答「谁包着谁」：
//     `diy2.turn` 根 → `diy2.step`（第 N 步）→ `diy2.llm.request` / `diy2.tool.<名>`，
//     以及 `diy2.tool.read_image` 下嵌套的 `diy2.vision.request`（视觉看图模型请求）。
//
// 数据源与执行同一份：`/api/traces/recent?chat=<chatId>`（内存环 + 落盘兜底），按 `trace_id`
// 分组、`parent_id` 建树。**只读、不做聚合** —— 树的形状就是 trace 自己的形状。

import { ChevronDown, ChevronRight } from 'lucide-react';
import * as React from 'react';

import { Button } from '@diy-agent/ui-shadcn';

import { diy2 as client } from '../store';
import type { RecentSpan } from './TraceLedger';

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
 *   · 同一 trace 里多条 root 按时刻升序（`diy2.compact` 可能与 `diy2.turn` 并存，
 *     正常都在 turn 下；孤儿与 root 并列时按时间说先后）；
 *   · 组的顺序：最新的一轮在最上面（按组内最早时刻倒序 —— 同时开跑的多轮按开始说）。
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

/** 一条 span 在树上的标题（人读的名字，不是原始 span 名） */
export function spanTitleOf(span: RecentSpan): string {
    const name = span.name;
    if (name === 'diy2.turn') return '轮次';
    if (name === 'diy2.step') {
        const n = num(span.attrs?.['diy2.step.number']);
        return n === undefined ? '步骤' : `步骤 ${String(n)}`;
    }
    if (name === 'diy2.llm.request') return '模型请求';
    if (name === 'diy2.vision.request') return '视觉请求';
    if (name === 'diy2.compact') return '压缩';
    if (name.startsWith('diy2.tool.')) return `工具 · ${name.slice('diy2.tool.'.length)}`;
    return name;
}

/** 一行右侧的摘要（只取一两个最有用的属性；没有就不写） */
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

function durationOf(span: RecentSpan): string {
    const d = span.duration_ms;
    if (d === undefined) return '—';
    if (d >= 1000) return `${(d / 1000).toFixed(2)}s`;
    return `${String(Math.round(d))}ms`;
}

function timeOf(span: RecentSpan): string {
    const t = atOf(span);
    if (t === 0) return '';
    const d = new Date(t);
    const pad = (n: number): string => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function Row({
    node,
    depth,
    collapsed,
    onToggle,
}: {
    node: SpanNode;
    depth: number;
    collapsed: ReadonlySet<string>;
    onToggle: (spanId: string) => void;
}): React.JSX.Element {
    const { span, children } = node;
    const hasKids = children.length > 0;
    const isCollapsed = collapsed.has(span.span_id);
    const summary = spanSummaryOf(span);
    const failed = span.status === 'error' || str(span.attrs?.['error.type']) !== undefined;
    return (
        <>
            <div
                className="flex min-w-0 items-center gap-1.5 rounded-sm py-0.5 pr-2 text-xs hover:bg-accent/50"
                style={{ paddingLeft: `${String(depth * 16 + 4)}px` }}
            >
                {hasKids ? (
                    <Button
                        variant="ghost"
                        size="icon-sm"
                        className="size-5 shrink-0"
                        aria-label={isCollapsed ? `展开 ${spanTitleOf(span)}` : `折叠 ${spanTitleOf(span)}`}
                        onClick={() => {
                            onToggle(span.span_id);
                        }}
                    >
                        {isCollapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
                    </Button>
                ) : (
                    <span className="inline-block size-5 shrink-0" aria-hidden="true" />
                )}
                <span className={failed ? 'shrink-0 font-medium text-destructive' : 'shrink-0 font-medium'}>
                    {spanTitleOf(span)}
                </span>
                {summary === '' ? null : (
                    <span className="min-w-0 truncate font-mono text-muted-foreground">{summary}</span>
                )}
                <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
                    {durationOf(span)}
                    {span.at === '' ? '' : ` · ${timeOf(span)}`}
                </span>
            </div>
            {hasKids && !isCollapsed
                ? children.map((child) => (
                      <Row
                          key={child.span.span_id}
                          node={child}
                          depth={depth + 1}
                          collapsed={collapsed}
                          onToggle={onToggle}
                      />
                  ))
                : null}
        </>
    );
}

/** 「debug」页签的本体：按 trace 分组、按 span 父子关系展开的树 */
export function TraceTree({ chatId }: { chatId: string }): React.JSX.Element {
    const [spans, setSpans] = React.useState<RecentSpan[] | undefined>(undefined);
    const [failed, setFailed] = React.useState<string | undefined>(undefined);
    const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(() => new Set<string>());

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
        void load();
        let timer: ReturnType<typeof setInterval> | undefined;
        const watch = client.watch;
        if (watch === undefined) {
            timer = setInterval(() => void load(), 2000);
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
        });
        return () => {
            alive = false;
            off();
        };
    }, [chatId]);

    const groups = React.useMemo(() => buildTraceForest(spans ?? []), [spans]);

    const toggle = React.useCallback((spanId: string): void => {
        setCollapsed((current) => {
            const next = new Set(current);
            if (next.has(spanId)) next.delete(spanId);
            else next.add(spanId);
            return next;
        });
    }, []);

    if (failed !== undefined) {
        return <div className="p-6 text-sm text-destructive">{failed}</div>;
    }
    if (spans === undefined) {
        return <div className="p-6 text-sm text-muted-foreground">读取中…</div>;
    }
    if (groups.length === 0) {
        return (
            <div className="mx-auto mt-16 max-w-md text-center text-sm text-muted-foreground">
                这个房间没有 trace span（内存和落盘都查过了）。
            </div>
        );
    }
    return (
        <div className="flex h-full min-h-0 flex-col">
            <div className="flex items-center gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
                <span>按 trace 的 span 树组织（{String(groups.length)} 条 trace · {String(spans.length)} 条 span）</span>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-2">
                {groups.map((group) => (
                    <section key={group.traceId} className="mb-3">
                        <header className="flex items-center gap-2 px-1 py-1 text-xs text-muted-foreground">
                            <span className="font-mono">{group.turnId ?? group.traceId.slice(0, 12)}</span>
                            <span>{group.at === 0 ? '' : new Date(group.at).toLocaleString()}</span>
                            <span className="ml-auto tabular-nums">{String(group.spanCount)} span</span>
                        </header>
                        <div className="rounded-md border border-border">
                            {group.roots.map((root) => (
                                <Row
                                    key={root.span.span_id}
                                    node={root}
                                    depth={0}
                                    collapsed={collapsed}
                                    onToggle={toggle}
                                />
                            ))}
                        </div>
                    </section>
                ))}
            </div>
        </div>
    );
}
