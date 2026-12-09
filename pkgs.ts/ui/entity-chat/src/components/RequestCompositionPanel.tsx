// RequestCompositionPanel —— **这一轮实际发了什么**：三段占比 + 逐条消息（u21）。
//
// 用户 2026-12-08：「关键是要能分析 agent 消息。以前的发送上下文树变量、请求 raw 内容的分析
// 都放到哪里分析？」—— 查清之后的结论是：数据早就有了（后端 `chat.requests` 读会话日志的
// `request` 记录），但**前端一次都没调过**。这个面板就是把那条通路接上。
//
// 与 `diy2 traces inspect` 的分工：
//   · 命令 / `server/inspect.ts` 能拿**完整正文**（从 trace span 的 `gen_ai.input.messages`）
//   · 这个面板走 `chat.requests`，拿到的是**结构摘要**（逐条 80 字 preview + 指纹 + 字节数）——
//     因为它是常驻界面，把几 MB 正文全塞进浏览器不合适；要看全文去命令或用观测后端。
//
// 为什么按「轮」分而不是按请求平铺：人问的永远是「这一轮为什么这么大」，不是「第 37 次请求」。
// 一轮里常有十几次请求（多步 + 重试），逐次列出来没人读；所以默认折叠成一行，
// 点开才看那一轮的构成，再点一次请求才看逐条。

import { ChevronDown, ChevronRight } from "lucide-react";
import * as React from "react";

import type { RequestRecord, Room } from "@diy-agent/chat-core";
import {
    Button,
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@diy-agent/ui-shadcn";

import { diy2 as client } from "../store";

/** 字节 → 人读（窗口动辄几百 KB，到 M 换单位） */
function kb(bytes: number): string {
    if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)}MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${String(bytes)}B`;
}

/** 一段（system / tools / messages）的字节与占比 */
function SegmentsBar({ record }: { record: RequestRecord }) {
    const total = Math.max(1, record.bytes);
    // 固定顺序与配色角色（DESIGN §1）：占比靠宽度说，不靠文字堆
    const parts = (["system", "tools", "messages"] as const).map((kind) => {
        const segment = record.segments.find((item) => item.kind === kind);
        return {
            kind,
            bytes: segment?.bytes ?? 0,
            share: (segment?.bytes ?? 0) / total,
        };
    });
    return (
        <div
            className="flex h-1.5 w-full overflow-hidden rounded-full bg-muted"
            role="img"
            aria-label="三段字节占比"
        >
            {parts.map((part) => (
                <div
                    key={part.kind}
                    className={
                        part.kind === "system"
                            ? "bg-primary"
                            : part.kind === "tools"
                              ? "bg-amber"
                              : "bg-muted-foreground"
                    }
                    style={{ width: `${Math.round(part.share * 100)}%` }}
                    title={`${part.kind} ${kb(part.bytes)}（${Math.round(part.share * 100)}%）`}
                />
            ))}
        </div>
    );
}

/** 一次请求：三段数字 + （可选）system 分节 / tools / 逐条消息 */
function RequestRow({
    record,
    index,
}: {
    record: RequestRecord;
    index: number;
}) {
    const [open, setOpen] = React.useState(false);
    const system = record.segments.find((segment) => segment.kind === "system");
    const tools = record.segments.find((segment) => segment.kind === "tools");
    const messages = record.segments.find(
        (segment) => segment.kind === "messages",
    );
    return (
        <div className="border-b py-1.5 last:border-b-0">
            <button
                type="button"
                className="flex w-full items-center gap-1.5 text-left text-xs"
                onClick={() => setOpen((value) => !value)}
                aria-expanded={open}
            >
                {open ? (
                    <ChevronDown className="size-3 shrink-0" />
                ) : (
                    <ChevronRight className="size-3 shrink-0" />
                )}
                <span className="shrink-0 tabular-nums text-muted-foreground">
                    #{index + 1}
                </span>
                <span className="shrink-0 tabular-nums">
                    {kb(record.bytes)}
                </span>
                <SegmentsBar record={record} />
            </button>
            {open ? (
                <div className="mt-1.5 space-y-2 pl-4 text-xs">
                    <dl className="space-y-0.5">
                        <div className="flex gap-3">
                            <dt className="w-20 shrink-0 text-muted-foreground">
                                system
                            </dt>
                            <dd className="tabular-nums">
                                {kb(system?.bytes ?? 0)}
                                {system?.systemChunks === undefined
                                    ? ""
                                    : ` · ${String(system.systemChunks.length)} 节`}
                            </dd>
                        </div>
                        <div className="flex gap-3">
                            <dt className="w-20 shrink-0 text-muted-foreground">
                                tools
                            </dt>
                            <dd className="tabular-nums">
                                {kb(tools?.bytes ?? 0)}
                                {tools?.tools === undefined
                                    ? ""
                                    : ` · ${String(tools.tools.length)} 个`}
                            </dd>
                        </div>
                        <div className="flex gap-3">
                            <dt className="w-20 shrink-0 text-muted-foreground">
                                messages
                            </dt>
                            <dd className="tabular-nums">
                                {kb(messages?.bytes ?? 0)}
                                {messages?.messages === undefined
                                    ? ""
                                    : ` · ${String(messages.messages.length)} 条`}
                            </dd>
                        </div>
                    </dl>
                    {system?.systemChunks !== undefined ? (
                        <div>
                            <div className="mb-0.5 text-muted-foreground">
                                system 分节（最大的在上面）
                            </div>
                            <ul className="space-y-0.5">
                                {[...system.systemChunks]
                                    .sort((a, b) => b.bytes - a.bytes)
                                    .slice(0, 8)
                                    .map((chunk) => (
                                        <li
                                            key={chunk.hash}
                                            className="flex gap-2"
                                        >
                                            <span className="shrink-0 tabular-nums text-muted-foreground">
                                                {kb(chunk.bytes)}
                                            </span>
                                            <span
                                                className="truncate"
                                                title={chunk.label}
                                            >
                                                {chunk.label}
                                            </span>
                                        </li>
                                    ))}
                            </ul>
                        </div>
                    ) : null}
                    {messages?.messages !== undefined ? (
                        <div>
                            <div className="mb-0.5 text-muted-foreground">
                                消息（逐条，末尾是这轮加的）
                            </div>
                            <ul className="max-h-56 space-y-0.5 overflow-y-auto">
                                {messages.messages.map((message, order) => (
                                    <li
                                        key={`${message.hash}-${String(order)}`}
                                        className="flex gap-2"
                                    >
                                        <span className="w-16 shrink-0 truncate text-muted-foreground">
                                            {message.role}
                                        </span>
                                        <span className="w-14 shrink-0 tabular-nums text-muted-foreground">
                                            {kb(message.bytes)}
                                        </span>
                                        <span
                                            className="truncate"
                                            title={message.preview}
                                        >
                                            {message.preview}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}

/**
 * 面板本体：按**轮**分组，最新一轮在最上面。
 *
 * `room` 为空（不在房间里）时什么都不渲染 —— 入口在底栏，没房间就没意义。
 */
export function RequestCompositionPanel({
    room,
    side = "up",
}: {
    room: Room;
    side?: "up" | "down";
}) {
    const [open, setOpen] = React.useState(false);
    const [records, setRecords] = React.useState<RequestRecord[] | undefined>(
        undefined,
    );
    const [failed, setFailed] = React.useState<string | undefined>(undefined);
    const supported = client.requests !== undefined;

    // 打开才拉：这是诊断面板，不该在每一轮都发一次请求
    React.useEffect(() => {
        if (!open || !supported || client.requests === undefined) return;
        let alive = true;
        void client
            .requests(room.id, { limit: 60 })
            .then((list) => {
                if (alive) setRecords(list);
            })
            .catch((error: unknown) => {
                if (alive)
                    setFailed(
                        error instanceof Error ? error.message : String(error),
                    );
            });
        return () => {
            alive = false;
        };
    }, [open, room.id, supported]);

    // 后端没有这个方法（老服务端）⇒ 不渲染入口，别给人一个点开是空的按钮
    if (!supported) return null;

    // 按轮分组（后端已按时间正序，这里翻成「新的在上面」）
    const grouped = new Map<number, RequestRecord[]>();
    for (const record of records ?? []) {
        const list = grouped.get(record.turn) ?? [];
        list.push(record);
        grouped.set(record.turn, list);
    }
    const turns = [...grouped.entries()].sort((a, b) => b[0] - a[0]);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        title="这一轮实际发了什么（三段字节 + 逐条消息）"
                        className="gap-1 text-muted-foreground"
                    />
                }
            >
                请求构成
                {records === undefined ? null : (
                    <span className="opacity-60">
                        {String(turns.length)} 轮
                    </span>
                )}
            </PopoverTrigger>
            <PopoverContent
                side={side === "up" ? "top" : "bottom"}
                align="start"
                className="w-96 p-0"
            >
                <div className="border-b px-3 py-2 text-xs text-muted-foreground">
                    每次模型请求实际发了什么（结构摘要，逐条只留 80 字；全文看{" "}
                    <code className="text-foreground">diy2 traces inspect</code>
                    ）
                </div>
                <div className="max-h-96 overflow-y-auto px-3">
                    {failed === undefined ? null : (
                        <p className="py-2 text-xs text-destructive">
                            {failed}
                        </p>
                    )}
                    {records === undefined && failed === undefined ? (
                        <p className="py-3 text-xs text-muted-foreground">
                            读取中…
                        </p>
                    ) : null}
                    {records !== undefined && records.length === 0 ? (
                        <p className="py-3 text-xs text-muted-foreground">
                            还没有请求记录：这一轮还没发过模型请求，或者会话日志不在这个数据根下。
                        </p>
                    ) : null}
                    {turns.map(([turn, list]) => (
                        <div
                            key={turn}
                            className="border-b py-2 last:border-b-0"
                        >
                            <div className="mb-1 flex items-baseline gap-2 text-xs">
                                <span className="font-medium">
                                    第 {turn} 轮
                                </span>
                                <span className="text-muted-foreground">
                                    {String(list.length)} 次请求 · 最后一次{" "}
                                    {kb(list[list.length - 1]?.bytes ?? 0)}
                                </span>
                            </div>
                            {list.map((record, index) => (
                                <RequestRow
                                    key={`${record.turnId}-${String(index)}`}
                                    record={record}
                                    index={index}
                                />
                            ))}
                        </div>
                    ))}
                </div>
            </PopoverContent>
        </Popover>
    );
}
