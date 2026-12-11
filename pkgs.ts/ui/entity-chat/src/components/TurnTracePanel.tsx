// TurnTracePanel —— **这一轮到底怎么跑的**：就地看 span 树（u28）。
//
// 用户 2026-12-09 原话：
//   「如何利用 otel 自己在页面里定制呢？现在用起来其实不是很方便，比如正在聊天的对话的
//     实际请求信息，到了 jaeger 里还要查询，很难找到，其实就是**当前监控**」
//
// 所以这个面板的定位**不是**「又一个观测页」，而是「对话旁边的仪表」：
// 人在聊天的当口问的永远是「这一轮现在跑哪了 / 刚才那步为什么慢」，
// 而跳去 Jaeger 要重新搜 trace、对上时间、再认出哪个 span 是哪一步 —— 上下文断了。
//
// 数据从 `<home>` 的**内存**里来（`/api/traces/recent?turn_id=`，见 `server/span-ring`）：
//   · 不用等落盘（文件出口是 5s 一批 + 按天轮转）；
//   · 不依赖 Jaeger / Langfuse（它们可能没配、连不上、或只采样了一部分）；
//   · 按 **turnId** 筛而不是 traceId —— 界面手里有的是前者。
//
// 与 `RequestCompositionPanel` 的分工（两个面板回答同一轮的两个面）：
//   · 那个：「发出去的内容是什么」（system / tools / messages 三段字节、逐条消息）
//   · 这个：「跑的过程对不对」（step / llm / tool 的耗时、token、花费、失败原因）

import { ChevronDown, ChevronRight } from "lucide-react";
import * as React from "react";

import type { Room } from "@diy-agent/chat-core";
import {
    Button,
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@diy-agent/ui-shadcn";

/** 内存出口的一条 span（与后端 `RecentSpanEntry` 同形） */
interface RecentSpan {
    name: string;
    trace_id: string;
    span_id: string;
    parent_id?: string;
    at: string;
    duration_ms?: number;
    status?: string;
    seq?: number;
    attrs?: Record<string, unknown>;
}

/** 树节点：按 `parent_id` 挂出来的那一层 */
interface SpanNode {
    span: RecentSpan;
    children: SpanNode[];
}

function ms(value: number | undefined): string {
    if (value === undefined) return "—";
    if (value >= 1000) return `${(value / 1000).toFixed(2)}s`;
    return `${String(value)}ms`;
}

/** 花费用「厘」这个量级说人话：一次调用常在 0.001~0.1 美元 */
function usd(value: unknown): string | undefined {
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    return value >= 0.01 ? `$${value.toFixed(3)}` : `$${value.toFixed(5)}`;
}

/**
 * 把扁平的 span 列表按 `parent_id` 挂成树。
 *
 * 为什么不用 trace 的层级字段：内存出口存的是一行行 span（与落盘同形），
 * 父子关系只有 `parent_id`。找不到父的（比如父已被挤出环形缓冲）当根处理 ——
 * **不能丢**：那恰恰是「跑了但不知道为什么缺了一段」的证据。
 */
function buildTree(spans: readonly RecentSpan[]): SpanNode[] {
    const nodes = new Map<string, SpanNode>();
    for (const span of spans) nodes.set(span.span_id, { span, children: [] });
    const roots: SpanNode[] = [];
    for (const node of nodes.values()) {
        const parentId = node.span.parent_id;
        const parent = parentId === undefined ? undefined : nodes.get(parentId);
        if (parent === undefined) roots.push(node);
        else parent.children.push(node);
    }
    // 同一层按开始时间排（`at` 是本地 ISO 串，同一天内字典序 = 时间序）
    const byTime = (a: SpanNode, b: SpanNode): number => a.span.at.localeCompare(b.span.at);
    roots.sort(byTime);
    for (const node of nodes.values()) node.children.sort(byTime);
    return roots;
}

/** span 名 → 人话（一眼看出这是哪一步） */
function labelOf(name: string): string {
    if (name === "diy2.turn") return "这一轮";
    if (name === "diy2.step") return "一步";
    if (name === "diy2.llm.request") return "模型请求";
    if (name === "diy2.compact") return "压缩";
    if (name === "diy2.rpc") return "RPC";
    if (name.startsWith("diy2.tool.")) return `工具 ${name.slice("diy2.tool.".length)}`;
    return name;
}

/**
 * 展开前也要能判断「这步慢不慢」——所以拆成两组：
 *   · `model`：可能很长（`deepseek/deepseek-v4.1-flash`），允许截断
 *   · `facts`：数字凭据（tok / 花费 / 首字 / 请求体量），**单独一行、不截**
 *
 * 为什么要拆（2026-12-09 实测反馈）：一行塞四个维度时，最右边的 `首字4...` 被裁掉了 ——
 * 而那恰好是判断「模型慢在排队还是慢在生成」的关键。
 */
function summaryOf(span: RecentSpan): { model?: string; facts: [string, string][] } {
    const attrs = span.attrs ?? {};
    const facts: [string, string][] = [];
    const tokensIn = attrs["gen_ai.usage.input_tokens"];
    const tokensOut = attrs["gen_ai.usage.output_tokens"];
    if (typeof tokensIn === "number") facts.push(["tok", `${String(tokensIn)}→${String(tokensOut ?? 0)} tok`]);
    const cost = usd(attrs["gen_ai.usage.cost"]);
    if (cost !== undefined) facts.push(["cost", cost]);
    const ttfb = attrs["diy2.llm.ttfb_ms"];
    if (typeof ttfb === "number") facts.push(["ttfb", `首字 ${ms(ttfb)}`]);
    const tools = attrs["diy2.step.tool_calls"];
    if (typeof tools === "number" && tools > 0) facts.push(["tools", `${String(tools)} 次工具`]);
    const bytes = attrs["diy2.request.bytes"];
    if (typeof bytes === "number") facts.push(["bytes", `请求 ${(bytes / 1024).toFixed(1)}KB`]);
    const model = attrs["gen_ai.request.model"];
    return { ...(typeof model === "string" ? { model } : {}), facts };
}

function SpanRow({
    node,
    depth,
    totalMs,
}: {
    node: SpanNode;
    depth: number;
    totalMs: number;
}): React.JSX.Element {
    const [open, setOpen] = React.useState(false);
    const span = node.span;
    const failed = span.status === "error";
    const { model, facts } = summaryOf(span);
    const attrs = span.attrs ?? {};
    const hasDetail = Object.keys(attrs).length > 0;
    return (
        <div>
            <button
                type="button"
                onClick={() => setOpen((value) => !value)}
                className="flex w-full items-center gap-1.5 rounded py-0.5 pr-1 text-left text-xs hover:bg-accent"
                // 缩进说明层级；`* 3` 是 12px 一档（与 `text-xs` 同宽，缩进才看得清）
                style={{ paddingLeft: `${String(4 + depth * 12)}px` }}
                disabled={!hasDetail}
            >
                {hasDetail ? (
                    open ? (
                        <ChevronDown className="size-3 shrink-0 opacity-60" />
                    ) : (
                        <ChevronRight className="size-3 shrink-0 opacity-60" />
                    )
                ) : (
                    <span className="size-3 shrink-0" />
                )}
                <span className={`shrink-0 ${failed ? "text-destructive" : "text-foreground"}`}>
                    {labelOf(span.name)}
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{ms(span.duration_ms)}</span>
                {/*
                  耗时占比条：光看「5.01s / 2.04s」要读数字比大小，
                  有条就变成「看谁长」——性能浮层的第一眼就该是这个。
                  宽度是运行时算的比例，不是 Tailwind 任意值（与 `SegmentsBar` 同一做法）。
                */}
                <span className="h-1 w-10 shrink-0 overflow-hidden rounded-full bg-muted" aria-hidden>
                    <span
                        className={failed ? "block h-full bg-destructive" : "block h-full bg-foreground/30"}
                        style={{
                            width: `${String(
                                totalMs <= 0 || span.duration_ms === undefined
                                    ? 0
                                    : Math.max(3, Math.round((span.duration_ms / totalMs) * 100)),
                            )}%`,
                        }}
                    />
                </span>
                {failed ? <span className="text-destructive">失败</span> : null}
                {model !== undefined ? (
                    <span className="min-w-0 truncate text-muted-foreground">{model}</span>
                ) : null}
            </button>
            {facts.length > 0 ? (
                // **第二行放数字**：一行塞「模型 + tok + 钱 + 首字」时，右边必然被裁
                // （实测反馈：`首字4...` 被截掉）。数字是判断「这步慢在哪」的凭据，
                // 单独一行且用正文色 —— 次要信息用 muted，凭据不该也变灰。
                <div
                    className="flex flex-wrap items-center gap-x-2 pb-0.5 text-xs"
                    style={{ paddingLeft: `${String(18 + depth * 12)}px` }}
                >
                    {facts.map(([key, value]) => (
                        <span key={key} className="tabular-nums text-foreground">
                            {value}
                        </span>
                    ))}
                </div>
            ) : null}
            {open
                ? Object.entries(attrs)
                      .filter(([key]) => !key.startsWith("langfuse.") && !key.startsWith("session."))
                      .sort(([a], [b]) => a.localeCompare(b))
                      .map(([key, value]) => (
                          <div
                              key={key}
                              className="flex gap-2 py-0.5 pr-1 text-xs text-muted-foreground"
                              style={{ paddingLeft: `${String(20 + depth * 12)}px` }}
                          >
                              <span className="shrink-0 opacity-70">{key}</span>
                              <span className="truncate text-foreground">
                                  {typeof value === "string" ? value : JSON.stringify(value)}
                              </span>
                          </div>
                      ))
                : null}
            {/* 子层加一条竖线：只靠缩进时，隔一两行就分不清谁是谁的孩子（实测反馈） */}
            {node.children.length > 0 ? (
                <div
                    className="border-l border-border"
                    style={{ marginLeft: `${String(10 + depth * 12)}px` }}
                >
                    {node.children.map((child) => (
                        <SpanRow key={child.span.span_id} node={child} depth={depth + 1} totalMs={totalMs} />
                    ))}
                </div>
            ) : null}
        </div>
    );
}

export function TurnTracePanel({ room }: { room: Room }): React.JSX.Element | null {
    const [open, setOpen] = React.useState(false);
    const [spans, setSpans] = React.useState<RecentSpan[] | undefined>(undefined);
    const [failed, setFailed] = React.useState<string | undefined>(undefined);
    const [turnId, setTurnId] = React.useState<string | undefined>(undefined);

    // 打开（或仍在跑）就拉：内存出口很便宜（一次数组遍历），但要**按轮**问
    React.useEffect(() => {
        if (!open) return;
        let alive = true;
        const load = async (): Promise<void> => {
            try {
                // 当前轮 = 最近一条带 `diy2.turn.id` 的 span（数据源只有 OTel，
                // 会话日志里的 request 记录已于 2026-12-11 移除）。
                let current = turnId;
                if (current === undefined) {
                    const probe = await fetch(
                        `/api/traces/recent?room=${encodeURIComponent(room.id)}&limit=200`,
                        { headers: { accept: "application/json" } },
                    );
                    if (!probe.ok) throw new Error(`HTTP ${String(probe.status)}`);
                    const body = (await probe.json()) as { enabled?: boolean; spans?: RecentSpan[] };
                    if (!alive) return;
                    if (body.enabled === false) {
                        setFailed("这条实例没装调用链（观测关着）");
                        return;
                    }
                    const latest = (body.spans ?? [])
                        .filter((span) => typeof span.attrs?.["diy2.turn.id"] === "string")
                        .reduce<RecentSpan | undefined>(
                            (best, span) => (best === undefined || span.at > best.at ? span : best),
                            undefined,
                        );
                    current =
                        typeof latest?.attrs?.["diy2.turn.id"] === "string"
                            ? (latest.attrs["diy2.turn.id"] as string)
                            : undefined;
                    if (alive && current !== undefined) setTurnId(current);
                    if (current === undefined) {
                        setSpans([]);
                        setFailed(undefined);
                        return;
                    }
                }
                const res = await fetch(
                    `/api/traces/recent?turn_id=${encodeURIComponent(current)}&limit=200`,
                    { headers: { accept: "application/json" } },
                );
                if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
                const body = (await res.json()) as { enabled?: boolean; spans?: RecentSpan[] };
                if (!alive) return;
                if (body.enabled === false) {
                    setFailed("这条实例没装调用链（观测关着）");
                    return;
                }
                setSpans(body.spans ?? []);
                setFailed(undefined);
            } catch (error) {
                if (alive) setFailed(error instanceof Error ? error.message : String(error));
            }
        };
        void load();
        // 轮的 id 一变（用户发了新消息）就跟着换，不然「当前监控」会停在上一轮
        const timer = setInterval(() => {
            void load();
        }, 2000);
        return () => {
            alive = false;
            clearInterval(timer);
        };
    }, [open, room.id, turnId]);

    const tree = React.useMemo(() => buildTree(spans ?? []), [spans]);
    const total = tree.reduce(
        (sum, node) => sum + (node.span.duration_ms ?? 0),
        0,
    );

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        title="这一轮怎么跑的（每步耗时 / token / 花费，来自内存，不跳 Jaeger）"
                        className="gap-1 text-muted-foreground"
                    />
                }
            >
                执行链
                {spans === undefined ? null : <span className="opacity-60">{String(spans.length)}</span>}
            </PopoverTrigger>
            <PopoverContent side="top" align="start" className="w-96 p-0">
                <div className="border-b px-3 py-2 text-xs text-muted-foreground">
                    这一轮怎么跑的（内存里的 trace，每 2 秒刷新；不用去 Jaeger 搜）
                    {turnId === undefined ? null : (
                        <code className="ml-1 text-foreground">{turnId.slice(0, 18)}</code>
                    )}
                </div>
                <div className="max-h-80 overflow-auto p-1">
                    {failed !== undefined ? (
                        <div className="p-2 text-xs text-destructive">{failed}</div>
                    ) : tree.length === 0 ? (
                        <div className="p-2 text-xs text-muted-foreground">
                            这一轮还没有 span（刚开始跑，或这一轮已被挤出内存缓冲）
                        </div>
                    ) : (
                        tree.map((node) => (
                            <SpanRow key={node.span.span_id} node={node} depth={0} totalMs={total} />
                        ))
                    )}
                </div>
                {tree.length > 0 ? (
                    <div className="border-t px-3 py-1.5 text-xs text-muted-foreground">
                        {/* 「这一轮 7.22s」已在第一行，这里再说一遍是噪音（实测反馈） */}
                        {String(spans?.length ?? 0)} 条 span
                    </div>
                ) : null}
            </PopoverContent>
        </Popover>
    );
}
