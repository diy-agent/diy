// NextRequestView —— 聊天页「下次请求」预览 tab：预估下一次请求的上下文 + 与上次实际请求的差异。
//
// 与「执行」视图的分工：执行说的是**已经发出去**的每一步（span / 内容仓）；
// 这里说的是**下一次将要发出去**的那份（现算 system / tools / messages + 下一步 vars 增量），
// 以 VS Code 式左右并排 diff 看「哪些变了、变化以什么形式出现」（新增消息 / 改写 / 变量增量块）。
// 数据源只有一条：`diy2.chat.nextRequest`（bot 校验 API 同一份）。

import * as React from 'react';

import type {
    NextRequestContent,
    NextRequestDeltaItem,
    NextRequestMessage,
    NextRequestPreview,
} from '@diy-agent/protocol';

import { diy2 } from '../store';
import { CodePane, SideBySideDiff } from './CodePane';

function kb(bytes: number): string {
    if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)}MB`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}KB`;
    return `${String(bytes)}B`;
}

function signedKb(bytes: number): string {
    const sign = bytes > 0 ? '+' : '';
    return `${sign}${kb(bytes)}`;
}

function messageTextOf(message: NextRequestMessage | undefined): string {
    if (message === undefined) return '';
    const parts: string[] = [];
    if (message.content !== undefined && message.content !== '') parts.push(message.content);
    if (message.toolCalls !== undefined) {
        for (const call of message.toolCalls) parts.push(`→ ${call.name}(${call.arguments ?? ''})`);
    }
    if (message.reasoning !== undefined && message.reasoning !== '') {
        parts.push(`[reasoning]\n${message.reasoning}`);
    }
    return parts.join('\n');
}

/** 一条新增消息的「更新形式」标签：vars 增量块 vs 普通用户/系统信封 vs 助手/工具 */
function formLabelOf(message: NextRequestMessage | undefined): string {
    const text = message?.content ?? '';
    if (message?.role === 'user' && text.startsWith('vars:')) return '变量增量（vars: 块）';
    if (message?.role === 'user') return 'user 消息（信封）';
    if (message?.role === 'assistant') return 'assistant 产出';
    if (message?.role === 'tool') return 'tool 结果';
    return message?.role ?? '未知';
}

function ChangeTag({ change }: { change: NextRequestDeltaItem['change'] }): React.JSX.Element {
    const cls =
        change === 'added'
            ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'
            : change === 'removed'
              ? 'bg-destructive/10 text-destructive'
              : 'bg-amber-500/15 text-amber-700 dark:text-amber-400';
    const text = change === 'added' ? '新增' : change === 'removed' ? '删除' : '改写';
    return <span className={`rounded px-1 py-0.5 text-xs font-medium ${cls}`}>{text}</span>;
}

function bytesLine(content: NextRequestContent): React.JSX.Element {
    return (
        <span className="tabular-nums">
            {kb(content.bytes.total)} = system {kb(content.bytes.system)} + tools {kb(content.bytes.tools)} + messages{' '}
            {kb(content.bytes.messages)}
        </span>
    );
}

function SyncBadge({ verdict }: { verdict: 'same' | 'changed' | 'unknown' }): React.JSX.Element {
    const cls =
        verdict === 'same'
            ? 'bg-muted text-muted-foreground'
            : verdict === 'changed'
              ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
              : 'bg-muted text-muted-foreground';
    const text = verdict === 'same' ? '未变' : verdict === 'changed' ? '有变化' : '未知';
    return <span className={`rounded px-1 py-0.5 text-xs ${cls}`}>{text}</span>;
}

function SystemDiff({ data }: { data: NextRequestPreview }): React.JSX.Element {
    const delta = data.delta;
    if (delta === undefined) return <div className="py-1 text-xs text-muted-foreground">没有可比基线。</div>;
    const changed = delta.system === 'changed';
    const before = data.baseline?.request.system ?? '';
    const after = data.next.system ?? '';
    return (
        <div className="rounded-md border border-border/60 p-2">
            <div className="flex flex-wrap items-center gap-2 pb-1 text-xs">
                <span className="font-medium text-foreground">system</span>
                <SyncBadge verdict={delta.system} />
                <span className="tabular-nums text-muted-foreground">
                    {kb(data.next.bytes.system)}
                    {delta.systemItems === undefined
                        ? ''
                        : ` · ${delta.systemItems
                              .map((item) => `${item.label} ${item.change === 'added' ? '+' : item.change === 'removed' ? '-' : '~'}${kb(Math.abs(item.deltaBytes))}`)
                              .join(' / ')}`}
                </span>
            </div>
            {changed ? (
                <SideBySideDiff before={before} after={after} height="max-h-96" />
            ) : (
                <div className="text-xs text-muted-foreground">与上一次请求的 system 逐字一致。</div>
            )}
        </div>
    );
}

function ToolsDiff({ data }: { data: NextRequestPreview }): React.JSX.Element {
    const delta = data.delta;
    if (delta === undefined) return <div className="py-1 text-xs text-muted-foreground">没有可比基线。</div>;
    const items = delta.toolItems ?? [];
    return (
        <div className="rounded-md border border-border/60 p-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-medium text-foreground">工具（{data.next.tools?.length ?? 0} 个）</span>
                <SyncBadge verdict={delta.tools} />
                <span className="tabular-nums text-muted-foreground">{kb(data.next.bytes.tools)}</span>
            </div>
            {items.length === 0 ? (
                <div className="pt-1 text-xs text-muted-foreground">工具名与描述与上一次请求一致。</div>
            ) : (
                <div className="space-y-0.5 pt-1 text-xs">
                    {items.map((item) => (
                        <div key={item.label} className="flex items-center gap-2">
                            <ChangeTag change={item.change} />
                            <span className="font-mono text-foreground">{item.label}</span>
                            <span className="tabular-nums text-muted-foreground">{signedKb(item.deltaBytes)}</span>
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
}

function MessageDelta({
    item,
    data,
}: {
    item: NextRequestDeltaItem;
    data: NextRequestPreview;
}): React.JSX.Element {
    const next = item.change === 'removed' ? undefined : data.next.messages[item.index - 1];
    const prev =
        item.prevIndex === undefined || data.baseline === undefined
            ? undefined
            : data.baseline.request.messages[item.prevIndex - 1];
    const after = messageTextOf(next);
    const before = messageTextOf(prev);
    const canDiff = item.change === 'modified' && before !== '' && after !== '';
    const shown = item.change === 'removed' ? prev : next;
    return (
        <div className="rounded-md border border-border/60 p-2">
            <div className="flex flex-wrap items-center gap-2 pb-1 text-xs">
                <ChangeTag change={item.change} />
                <span className="rounded bg-muted px-1 py-0.5 font-medium text-foreground">{item.role}</span>
                <span className="tabular-nums text-muted-foreground">#{String(item.index)}</span>
                {item.prevIndex === undefined ? null : (
                    <span className="tabular-nums text-muted-foreground">旧 #{String(item.prevIndex)}</span>
                )}
                <span className="rounded bg-primary/10 px-1 py-0.5 text-primary">{formLabelOf(shown)}</span>
                <span className="tabular-nums text-muted-foreground">
                    {kb(item.bytes)}（{signedKb(item.deltaBytes)}）
                </span>
            </div>
            {canDiff ? (
                <SideBySideDiff before={before} after={after} height="max-h-96" />
            ) : (
                <CodePane
                    text={after === '' ? before : after}
                    empty="（这一条没有可展示的正文）"
                    height="max-h-96"
                />
            )}
        </div>
    );
}

function DiffPane({ data }: { data: NextRequestPreview }): React.JSX.Element {
    const delta = data.delta;
    if (delta === undefined) {
        return (
            <div className="rounded border border-border/60 px-2 py-1 text-xs text-muted-foreground">
                {data.note ?? '还没有上一次实际请求可比 —— 先看「全量」了解这一次会发什么。'}
            </div>
        );
    }
    return (
        <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
                <span className="font-medium text-foreground">相对上一次请求</span>
                <span className="text-muted-foreground">{delta.summary}</span>
                {data.baseline === undefined ? null : (
                    <span className="tabular-nums text-muted-foreground">
                        基线 {data.baseline.turnId} · step {String(data.baseline.seq)} · {data.baseline.at}
                    </span>
                )}
            </div>
            {data.varsDelta === null || data.varsDelta === undefined ? null : (
                <div className="rounded-md border border-primary/40 bg-primary/5 p-2">
                    <div className="flex flex-wrap items-center gap-2 pb-1 text-xs">
                        <span className="font-medium text-foreground">下一步变量增量（以 user 消息追加）</span>
                        <span className="font-mono text-muted-foreground">
                            {data.varsDelta.paths.join(', ') || '（空路径）'}
                        </span>
                    </div>
                    <CodePane
                        text={data.varsDelta.text}
                        empty="（没有增量文本）"
                        height="max-h-48"
                    />
                </div>
            )}
            <SystemDiff data={data} />
            <ToolsDiff data={data} />
            <div className="space-y-2">
                <div className="text-xs font-medium text-foreground">
                    消息变化（{String(delta.items.length)} 处）
                </div>
                {delta.rewritten ? (
                    <div className="rounded border border-amber-500/40 px-2 py-1 text-xs text-amber-600">
                        历史整体重写（压缩后）：旧消息大多对不上新消息，逐条对齐不可靠，请看「全量」。
                    </div>
                ) : delta.items.length === 0 ? (
                    <div className="rounded border border-border/60 px-2 py-1 text-xs text-muted-foreground">
                        消息与上一次请求一致。
                    </div>
                ) : (
                    delta.items.map((item) => (
                        <MessageDelta
                            key={`${item.change}:${String(item.index)}:${String(item.prevIndex ?? '')}`}
                            item={item}
                            data={data}
                        />
                    ))
                )}
            </div>
        </div>
    );
}

function FullPane({ data }: { data: NextRequestPreview }): React.JSX.Element {
    const next = data.next;
    return (
        <div className="space-y-2">
            <div className="rounded-md border border-border/60 p-2">
                <div className="flex flex-wrap items-center gap-2 pb-1 text-xs">
                    <span className="font-medium text-foreground">system</span>
                    <span className="tabular-nums text-muted-foreground">{kb(next.bytes.system)}</span>
                    {next.systemChunks === undefined ? null : (
                        <span className="text-muted-foreground">
                            {next.systemChunks.map((chunk) => `${chunk.label} ${kb(chunk.bytes)}`).join(' · ')}
                        </span>
                    )}
                </div>
                <CodePane text={next.system} empty="（没有 system）" height="max-h-96" />
            </div>
            <div className="rounded-md border border-border/60 p-2">
                <div className="pb-1 text-xs font-medium text-foreground">
                    工具（{String(next.tools?.length ?? 0)} 个 · {kb(next.bytes.tools)}）
                </div>
                {(next.tools ?? []).length === 0 ? (
                    <div className="text-xs text-muted-foreground">（没有工具）</div>
                ) : (
                    <div className="space-y-1">
                        {(next.tools ?? []).map((tool) => (
                            <details key={tool.name} className="text-xs">
                                <summary className="flex cursor-default items-center gap-2">
                                    <span className="font-mono text-foreground">{tool.name}</span>
                                    <span className="tabular-nums text-muted-foreground">{kb(tool.bytes)}</span>
                                    <span className="truncate text-muted-foreground">
                                        {(tool.description ?? '').slice(0, 90)}
                                    </span>
                                </summary>
                                <CodePane
                                    text={tool.description}
                                    empty="（无描述）"
                                    height="max-h-48"
                                />
                            </details>
                        ))}
                    </div>
                )}
            </div>
            <div className="rounded-md border border-border/60 p-2">
                <div className="pb-1 text-xs font-medium text-foreground">
                    消息（{String(next.messages.length)} 条 · {kb(next.bytes.messages)}）
                </div>
                {next.messages.length === 0 ? (
                    <div className="text-xs text-muted-foreground">（还没有历史消息）</div>
                ) : (
                    <div className="space-y-1">
                        {next.messages.map((message, index) => {
                            const text = messageTextOf(message);
                            return (
                                <details key={`${String(index)}:${message.role}:${message.preview ?? ''}`} className="text-xs">
                                    <summary className="flex cursor-default items-center gap-2">
                                        <span className="w-8 shrink-0 tabular-nums text-muted-foreground">
                                            #{String(index + 1)}
                                        </span>
                                        <span className="rounded bg-muted px-1 py-0.5 font-medium text-foreground">
                                            {message.role}
                                        </span>
                                        <span className="rounded bg-primary/10 px-1 py-0.5 text-primary">
                                            {formLabelOf(message)}
                                        </span>
                                        <span className="w-14 shrink-0 text-right tabular-nums text-muted-foreground">
                                            {kb(message.bytes)}
                                        </span>
                                        <span className="min-w-0 truncate text-muted-foreground">
                                            {message.preview ?? ''}
                                        </span>
                                    </summary>
                                    <CodePane text={text} empty="（这一条没有可展示的正文）" height="max-h-96" />
                                </details>
                            );
                        })}
                    </div>
                )}
            </div>
        </div>
    );
}

export function NextRequestView({ chatId }: { chatId: string }): React.JSX.Element {
    const [data, setData] = React.useState<NextRequestPreview | undefined>(undefined);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [loading, setLoading] = React.useState(false);
    const [pane, setPane] = React.useState<'diff' | 'full'>('diff');
    const [tick, setTick] = React.useState(0);

    React.useEffect(() => {
        let alive = true;
        setLoading(true);
        void diy2.chat
            .nextRequest(chatId)
            .then((preview) => {
                if (!alive) return;
                setData(preview);
                setError(undefined);
            })
            .catch((cause: unknown) => {
                if (!alive) return;
                setError(cause instanceof Error ? cause.message : String(cause));
            })
            .finally(() => {
                if (alive) setLoading(false);
            });
        return () => {
            alive = false;
        };
    }, [chatId, tick]);

    // 正在跑一轮时浅轮询（预览「当前轮下一步」）；空闲时只在打开/手动刷新时拉
    React.useEffect(() => {
        if (data?.running !== true) return;
        const timer = setInterval(() => setTick((value) => value + 1), 3000);
        return () => clearInterval(timer);
    }, [data?.running]);

    return (
        <div className="flex min-h-0 flex-1 flex-col overflow-auto p-3">
            <div className="flex flex-wrap items-center gap-2 pb-2 text-xs">
                <span className="text-sm font-medium text-foreground">下次请求</span>
                {data?.running === true ? (
                    <span className="rounded bg-primary/10 px-1.5 py-0.5 text-primary">运行中 · 当前轮下一步</span>
                ) : null}
                {data === undefined ? null : (
                    <>
                        <span className="tabular-nums text-muted-foreground">预估 {bytesLine(data.next)}</span>
                        {data.modelKey === undefined ? null : (
                            <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-muted-foreground">
                                {data.modelKey}
                            </span>
                        )}
                    </>
                )}
                <button
                    type="button"
                    className="ml-auto rounded border border-border px-1.5 py-0.5 text-muted-foreground hover:text-foreground"
                    disabled={loading}
                    onClick={() => setTick((value) => value + 1)}
                >
                    {loading ? '读取中…' : '刷新'}
                </button>
            </div>
            <div className="flex flex-wrap items-center gap-2 pb-2 text-xs text-muted-foreground">
                <span>
                    预估 = 当前 transcript + 待发队列 + 下一步变量增量（不含尚未发出的新用户消息）；system
                    原文，消息 / 工具字节按归一正文估算。
                </span>
                {data?.note === undefined ? null : <span className="text-amber-600">{data.note}</span>}
            </div>
            {error === undefined ? null : (
                <div className="mb-2 rounded border border-destructive/40 bg-destructive/10 px-2 py-1 text-xs text-destructive">
                    {error}
                </div>
            )}
            {data === undefined ? (
                <div className="py-3 text-xs text-muted-foreground">{loading ? '读取中…' : '没有数据'}</div>
            ) : (
                <>
                    <div className="flex items-center gap-1 pb-2 text-xs">
                        {(['diff', 'full'] as const).map((item) => (
                            <button
                                key={item}
                                type="button"
                                onClick={() => setPane(item)}
                                className={
                                    pane === item
                                        ? 'rounded border border-border bg-muted px-1.5 py-0.5 text-foreground'
                                        : 'rounded border border-transparent px-1.5 py-0.5 text-muted-foreground hover:text-foreground'
                                }
                            >
                                {item === 'diff' ? '差异' : '全量'}
                            </button>
                        ))}
                    </div>
                    {pane === 'diff' ? <DiffPane data={data} /> : <FullPane data={data} />}
                </>
            )}
        </div>
    );
}
