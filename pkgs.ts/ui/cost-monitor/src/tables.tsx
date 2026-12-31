// tables.tsx —— 花费分析「表格视图」的四张长表（版本维度 / 压缩记录 / 冷却时间 / 逐请求明细）。
//
// #272 重构：表格不再是第一视角（默认图），并且长表要**折叠 + 分页** ——
//   · 折叠：版本维度 / 压缩记录 / 冷却时间默认收起（标题上带条数），点开才渲染行；
//   · 分页：每张表只渲染一页（逐请求 50 行 / 版本 10 行 / 压缩 20 行），不再一次铺几百行。

import * as React from 'react';

import { Button, Collapsible, CollapsibleContent, CollapsibleTrigger, cn } from '@diy-agent/ui-shadcn';

import {
    ATTR_ORDER,
    GAP_BUCKET_LABEL,
    durationMsWords,
    durationWords,
    money,
    num,
    pct,
    timeStr,
    versionKeyOf,
    type CostRow,
    type GapBucketStat,
    type HighlightTarget,
} from './derive';
import { AttrPill, RequestDetail } from './parts';
import type { CostContextSegment, CostVersionStat } from './types';

/** 表格分页大小（长表不一次渲染完） */
export const REQUEST_PAGE_SIZE = 50;
export const VERSION_PAGE_SIZE = 10;
export const COMPACTION_PAGE_SIZE = 20;

/** 分页条（单页时不渲染） */
export function Pager({
    page,
    total,
    pageSize,
    onChange,
}: {
    page: number;
    total: number;
    pageSize: number;
    onChange: (page: number) => void;
}): React.ReactNode {
    const pages = Math.max(1, Math.ceil(total / pageSize));
    if (total <= pageSize) return null;
    const current = Math.min(Math.max(0, page), pages - 1);
    return (
        <div className="mt-1.5 flex flex-wrap items-center justify-end gap-1.5 text-xs text-muted-foreground">
            <span className="tabular-nums">
                第 {current + 1} / {pages} 页 · 共 {num(total)} 条
            </span>
            <Button variant="outline" size="xs" disabled={current <= 0} onClick={() => onChange(current - 1)}>
                上一页
            </Button>
            <Button variant="outline" size="xs" disabled={current >= pages - 1} onClick={() => onChange(current + 1)}>
                下一页
            </Button>
        </div>
    );
}

/** 可折叠分区（表格视图里的长表：默认收起，标题上带条数） */
export function CollapsibleSection({
    title,
    hint,
    summary,
    open,
    onOpenChange,
    testId,
    children,
}: {
    title: string;
    hint: string;
    summary: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    testId?: string;
    children: React.ReactNode;
}): React.ReactNode {
    return (
        <Collapsible
            open={open}
            onOpenChange={onOpenChange}
            className="rounded-lg border border-border bg-card"
            data-testid={testId}
        >
            <CollapsibleTrigger className="flex w-full min-w-0 flex-wrap items-baseline gap-2 px-2.5 py-2 text-left text-xs hover:bg-muted/40">
                <span className="font-medium">
                    {open ? '▾' : '▸'} {title}
                </span>
                <span className="min-w-0 text-muted-foreground">{hint}</span>
                <span className="ml-auto shrink-0 text-muted-foreground tabular-nums">{summary}</span>
            </CollapsibleTrigger>
            <CollapsibleContent className="min-w-0 border-t border-border px-2.5 py-2">{children}</CollapsibleContent>
        </Collapsible>
    );
}

export function VersionTable({
    versions,
    currentVersion,
    activeVersion,
    onSelectVersion,
    hlIs,
    toggleHighlight,
    page,
    onPageChange,
}: {
    versions: readonly CostVersionStat[];
    currentVersion?: string;
    activeVersion: string;
    onSelectVersion: (key: string) => void;
    hlIs: (field: HighlightTarget['field'], value: string) => boolean;
    toggleHighlight: (target: HighlightTarget) => void;
    page: number;
    onPageChange: (page: number) => void;
}): React.ReactNode {
    if (versions.length === 0) {
        return <div className="py-4 text-center text-xs text-muted-foreground">还没有带金额的请求</div>;
    }
    const slice = versions.slice(page * VERSION_PAGE_SIZE, (page + 1) * VERSION_PAGE_SIZE);
    return (
        <>
            <div className="overflow-x-auto">
                <table className="w-full text-xs">
                    <thead className="text-muted-foreground">
                        <tr className="border-b border-border">
                            <th className="px-1 py-1 text-left">版本</th>
                            <th className="px-1 py-1 text-right">请求数</th>
                            <th className="px-1 py-1 text-right">花费</th>
                            <th className="px-1 py-1 text-right">多付</th>
                            <th className="px-1 py-1 text-right">已知换段</th>
                            <th className="px-1 py-1 text-right">我们破坏缓存</th>
                            <th className="px-1 py-1 text-right">服务商侧</th>
                        </tr>
                    </thead>
                    <tbody>
                        {slice.map((v) => {
                            const key = v.version ?? '__none';
                            const isCurrent = v.version !== null && v.version === currentVersion;
                            const isActive = activeVersion === key;
                            const clickable = v.requests > 0;
                            return (
                                <tr
                                    key={key}
                                    data-testid={`cost-version-${key}`}
                                    title={
                                        v.firstAt === null
                                            ? '还没有请求'
                                            : `${timeStr(v.firstAt)} → ${timeStr(v.lastAt)}`
                                    }
                                    className={cn(
                                        'border-b border-border/50',
                                        clickable && 'cursor-pointer hover:bg-accent/60',
                                        isActive && 'bg-accent',
                                        isCurrent && !isActive && 'bg-accent/40',
                                        isCurrent && 'font-medium',
                                    )}
                                    onClick={() => {
                                        if (!clickable) return;
                                        onSelectVersion(activeVersion === key ? '' : key);
                                    }}
                                >
                                    <td className="px-1 py-1">
                                        <span className="font-mono">{v.version ?? '未记录'}</span>
                                        {isCurrent ? (
                                            <span className="ml-1 inline-block rounded-full border border-border bg-muted px-1.5 py-px text-xs text-muted-foreground">
                                                当前
                                            </span>
                                        ) : null}
                                    </td>
                                    <td className="px-1 py-1 text-right tabular-nums">{num(v.requests)}</td>
                                    <td className="px-1 py-1 text-right tabular-nums">{money(v.cost)}</td>
                                    <td className="px-1 py-1 text-right tabular-nums">{money(v.wasted)}</td>
                                    <td className="px-1 py-1 text-right tabular-nums">
                                        <button
                                            type="button"
                                            data-testid={`cost-version-hl-${key}-known-reset`}
                                            className={cn(
                                                'cursor-pointer rounded px-1 hover:bg-accent/60',
                                                hlIs('attr', 'known-reset') && 'ring-1 ring-ring',
                                            )}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                toggleHighlight({ field: 'attr', value: 'known-reset' });
                                            }}
                                        >
                                            {num(v.attrs['known-reset'])}
                                        </button>
                                    </td>
                                    <td
                                        className={cn(
                                            'px-1 py-1 text-right tabular-nums',
                                            v.attrs.self > 0 && 'text-destructive',
                                        )}
                                    >
                                        <button
                                            type="button"
                                            data-testid={`cost-version-hl-${key}-self`}
                                            className="cursor-pointer rounded px-1 hover:bg-accent/60"
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                toggleHighlight({ field: 'attr', value: 'self' });
                                            }}
                                        >
                                            {num(v.attrs.self)}
                                        </button>
                                    </td>
                                    <td className="px-1 py-1 text-right tabular-nums">
                                        <button
                                            type="button"
                                            data-testid={`cost-version-hl-${key}-provider`}
                                            className={cn(
                                                'cursor-pointer rounded px-1 hover:bg-accent/60',
                                                hlIs('attr', 'provider') && 'ring-1 ring-ring',
                                            )}
                                            onClick={(e) => {
                                                e.stopPropagation();
                                                toggleHighlight({ field: 'attr', value: 'provider' });
                                            }}
                                        >
                                            {num(v.attrs.provider)}
                                        </button>
                                    </td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
            <Pager page={page} total={versions.length} pageSize={VERSION_PAGE_SIZE} onChange={onPageChange} />
        </>
    );
}

/** 一条压缩记录（段尾带 compaction 的上下文段） */
export type SegWithCompaction = CostContextSegment & { readonly compaction: NonNullable<CostContextSegment['compaction']> };

export function CompactionsTable({
    segments,
    page,
    onPageChange,
}: {
    segments: readonly SegWithCompaction[];
    page: number;
    onPageChange: (page: number) => void;
}): React.ReactNode {
    if (segments.length === 0) {
        return <div className="py-4 text-center text-xs text-muted-foreground">还没有压缩记录</div>;
    }
    const slice = segments.slice(page * COMPACTION_PAGE_SIZE, (page + 1) * COMPACTION_PAGE_SIZE);
    return (
        <>
            <div className="overflow-x-auto">
                <table className="w-full text-xs">
                    <thead className="text-muted-foreground">
                        <tr className="border-b border-border">
                            <th className="px-1 py-1 text-left">时间</th>
                            <th className="px-1 py-1 text-left">来源</th>
                            <th className="px-1 py-1 text-left">原因</th>
                            <th className="px-1 py-1 text-right">压掉</th>
                            <th className="px-1 py-1 text-right">前→后</th>
                            <th className="px-1 py-1 text-right">耗时</th>
                            <th className="px-1 py-1 text-left">摘要</th>
                            <th className="px-1 py-1 text-right">段花费</th>
                            <th className="px-1 py-1 text-right">段命中率</th>
                        </tr>
                    </thead>
                    <tbody>
                        {slice.map((seg) => {
                            const c = seg.compaction;
                            const usage = c.summaryUsage;
                            return (
                                <tr
                                    key={`${c.contextId}-${String(c.at)}`}
                                    className="border-b border-border/50"
                                    data-testid={`cost-compaction-${c.contextId}`}
                                >
                                    <td className="px-1 py-1 whitespace-nowrap">{timeStr(c.at)}</td>
                                    <td className="px-1 py-1 whitespace-nowrap">
                                        {c.origin === 'auto' ? '自动' : c.origin === 'manual' ? '手动' : '—'}
                                        {c.source === null ? '' : ` · ${c.source}`}
                                    </td>
                                    <td className="px-1 py-1">{c.reason ?? '—'}</td>
                                    <td className="px-1 py-1 text-right tabular-nums">{num(c.dropped)}</td>
                                    <td className="px-1 py-1 text-right tabular-nums whitespace-nowrap">
                                        {num(c.before.entries)} → {num(c.after.entries)}
                                    </td>
                                    <td className="px-1 py-1 text-right tabular-nums whitespace-nowrap">
                                        {durationMsWords(c.durationMs)}
                                    </td>
                                    <td className="px-1 py-1 whitespace-nowrap">
                                        {c.summarized
                                            ? `摘要 ${num(c.summaryChars ?? 0)} 字${usage === null ? '' : ` · ${num(usage.inputTokens)}/${num(usage.outputTokens)} tok`}`
                                            : '不摘要'}
                                    </td>
                                    <td className="px-1 py-1 text-right tabular-nums">{money(seg.cost)}</td>
                                    <td className="px-1 py-1 text-right tabular-nums">{pct(seg.hitRatio)}</td>
                                </tr>
                            );
                        })}
                    </tbody>
                </table>
            </div>
            <Pager page={page} total={segments.length} pageSize={COMPACTION_PAGE_SIZE} onChange={onPageChange} />
        </>
    );
}

export function GapTable({
    stats,
    hlIs,
    toggleHighlight,
}: {
    stats: readonly GapBucketStat[];
    hlIs: (field: HighlightTarget['field'], value: string) => boolean;
    toggleHighlight: (target: HighlightTarget) => void;
}): React.ReactNode {
    if (stats.length === 0) {
        return <div className="py-4 text-center text-xs text-muted-foreground">当前筛选下没有请求</div>;
    }
    return (
        <div className="overflow-x-auto">
            <table className="w-full text-xs">
                <thead className="text-muted-foreground">
                    <tr className="border-b border-border">
                        <th className="px-1 py-1 text-left">间隔档位</th>
                        <th className="px-1 py-1 text-right">请求数</th>
                        <th className="px-1 py-1 text-right" title="ΣcacheRead / Σinput（token 加权）">命中率(加权)</th>
                        <th className="px-1 py-1 text-right" title="该档请求的花费合计（总费用）">总花费</th>
                        <th className="px-1 py-1 text-right" title="未命中多花的钱（wasted）">多付(未命中)</th>
                        <th className="px-1 py-1 text-right">已知换段</th>
                        <th className="px-1 py-1 text-right">服务商侧</th>
                        <th className="px-1 py-1 text-right">我们破坏缓存</th>
                        <th className="px-1 py-1 text-right">平均间隔</th>
                    </tr>
                </thead>
                <tbody>
                    {stats.map((s) => (
                        <tr key={s.bucket} data-testid={`cost-gap-${s.bucket}`} className="border-b border-border/50">
                            <td className="px-1 py-1">{GAP_BUCKET_LABEL[s.bucket]}</td>
                            <td className="px-1 py-1 text-right tabular-nums">{num(s.n)}</td>
                            <td
                                className="px-1 py-1 text-right tabular-nums"
                                title={`命中 ${num(s.hitN)} / ${num(s.n)} 次`}
                            >
                                {pct(s.hitRate)}
                            </td>
                            <td className="px-1 py-1 text-right tabular-nums">{money(s.cost)}</td>
                            <td className="px-1 py-1 text-right tabular-nums">{money(s.wasted)}</td>
                            <td className="px-1 py-1 text-right tabular-nums">
                                <button
                                    type="button"
                                    data-testid={`cost-gap-hl-${s.bucket}-known-reset`}
                                    className={cn(
                                        'cursor-pointer rounded px-1 hover:bg-accent/60',
                                        hlIs('attr', 'known-reset') && 'ring-1 ring-ring',
                                    )}
                                    onClick={() => toggleHighlight({ field: 'attr', value: 'known-reset' })}
                                >
                                    {num(s.knownResetN)}
                                </button>
                            </td>
                            <td className="px-1 py-1 text-right tabular-nums">
                                <button
                                    type="button"
                                    data-testid={`cost-gap-hl-${s.bucket}-provider`}
                                    className={cn(
                                        'cursor-pointer rounded px-1 hover:bg-accent/60',
                                        hlIs('attr', 'provider') && 'ring-1 ring-ring',
                                    )}
                                    onClick={() => toggleHighlight({ field: 'attr', value: 'provider' })}
                                >
                                    {num(s.providerN)}
                                </button>
                            </td>
                            <td className={cn('px-1 py-1 text-right tabular-nums', s.selfN > 0 && 'text-destructive')}>
                                <button
                                    type="button"
                                    data-testid={`cost-gap-hl-${s.bucket}-self`}
                                    className="cursor-pointer rounded px-1 hover:bg-accent/60"
                                    onClick={() => toggleHighlight({ field: 'attr', value: 'self' })}
                                >
                                    {num(s.selfN)}
                                </button>
                            </td>
                            <td className="px-1 py-1 text-right tabular-nums">
                                {s.avgGapMin === null ? '—' : durationWords(s.avgGapMin)}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
}

export type RequestSortKey =
    | 'at'
    | 'chatName'
    | 'provider'
    | 'appVersion'
    | 'step'
    | 'inputTokens'
    | 'hitRatio'
    | 'cost'
    | 'attr';

/** 逐请求明细表的列（列头可点排序；align 决定表头/单元格对齐） */
export const REQUEST_SORT_COLUMNS: ReadonlyArray<{
    readonly key: RequestSortKey;
    readonly label: string;
    readonly align: 'left' | 'right';
}> = [
    { key: 'at', label: '时间', align: 'left' },
    { key: 'chatName', label: '房间', align: 'left' },
    { key: 'provider', label: '供应商', align: 'left' },
    { key: 'appVersion', label: '版本', align: 'left' },
    { key: 'step', label: 'step', align: 'right' },
    { key: 'inputTokens', label: 'input', align: 'right' },
    { key: 'hitRatio', label: '命中率', align: 'right' },
    { key: 'cost', label: '花费', align: 'right' },
    { key: 'attr', label: '归因', align: 'left' },
];

/** 文本列首次点列头默认 A→Z；数值列默认大→小 */
export const REQUEST_SORT_TEXT_KEYS: ReadonlySet<RequestSortKey> = new Set<RequestSortKey>([
    'chatName',
    'provider',
    'appVersion',
    'attr',
]);

export function requestSortValue(r: CostRow, key: RequestSortKey): number | string {
    switch (key) {
        case 'at':
            return r.at;
        case 'chatName':
            return r.chatName;
        case 'provider':
            return r.provider;
        case 'appVersion':
            return versionKeyOf(r.appVersion);
        case 'step':
            return r.step;
        case 'inputTokens':
            return r.inputTokens;
        case 'hitRatio':
            return r.hitRatio;
        case 'cost':
            return r.cost;
        case 'attr':
            return ATTR_ORDER.indexOf(r.attr);
    }
}

export function RequestsTable({
    rows,
    total,
    detail,
    selectedId,
    onSelect,
    sort,
    onToggleSort,
    page,
    onPageChange,
}: {
    /** 当前页的行（服务端分页：一页 50 行） */
    rows: readonly CostRow[];
    /** 过滤后的总行数（服务端给） */
    total: number;
    /** 选中行的详情（含同一轮各 step；服务端按 id 取） */
    detail?: { readonly row: CostRow; readonly turnRows: readonly CostRow[] } | null;
    selectedId: number | null;
    onSelect: (id: number | null) => void;
    sort: { key: RequestSortKey; dir: 'asc' | 'desc' };
    onToggleSort: (key: RequestSortKey) => void;
    page: number;
    onPageChange: (page: number) => void;
}): React.ReactNode {
    if (total === 0) {
        return <div className="py-8 text-center text-xs text-muted-foreground">当前范围 / 过滤下没有请求</div>;
    }
    const slice = rows;
    return (
        <>
            <div className="overflow-x-auto">
                <table className="w-full text-xs">
                    <thead className="bg-card text-muted-foreground">
                        <tr className="border-b border-border">
                            {REQUEST_SORT_COLUMNS.map((col) => {
                                const active = sort.key === col.key;
                                return (
                                    <th
                                        key={col.key}
                                        scope="col"
                                        aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                                        className={cn('px-1 py-1', col.align === 'left' ? 'text-left' : 'text-right')}
                                    >
                                        <button
                                            type="button"
                                            data-sort={col.key}
                                            onClick={() => onToggleSort(col.key)}
                                            title={`按${col.label}排序`}
                                            className={cn(
                                                'inline-flex cursor-pointer items-center gap-0.5 bg-transparent p-0 hover:text-foreground',
                                                active ? 'text-foreground' : 'text-muted-foreground',
                                                col.align === 'right' ? 'flex-row-reverse' : '',
                                            )}
                                        >
                                            {col.label}
                                            <span aria-hidden="true">
                                                {active ? (sort.dir === 'asc' ? '▲' : '▼') : '⇅'}
                                            </span>
                                        </button>
                                    </th>
                                );
                            })}
                        </tr>
                    </thead>
                    <tbody>
                        {slice.map((r) => (
                            <React.Fragment key={r.id}>
                                <tr
                                    className={cn(
                                        'cursor-pointer border-b border-border/50 hover:bg-accent/50',
                                        selectedId === r.id && 'bg-accent',
                                    )}
                                    onClick={() => onSelect(selectedId === r.id ? null : r.id)}
                                >
                                    <td className="px-1 py-1 tabular-nums">{timeStr(r.at)}</td>
                                    <td className="max-w-32 truncate px-1 py-1">{r.chatName}</td>
                                    <td className="px-1 py-1">{r.provider}</td>
                                    <td className="px-1 py-1 font-mono">{r.appVersion ?? '未记录'}</td>
                                    <td className="px-1 py-1 text-right tabular-nums">{r.step}</td>
                                    <td className="px-1 py-1 text-right tabular-nums">{num(r.inputTokens)}</td>
                                    <td className="px-1 py-1 text-right tabular-nums">{pct(r.hitRatio)}</td>
                                    <td className="px-1 py-1 text-right font-medium tabular-nums">{money(r.cost)}</td>
                                    <td className="px-1 py-1">
                                        <AttrPill attr={r.attr} resetKind={r.resetKind} />
                                        {r.diffText !== '' ? (
                                            <span className="ml-1 text-muted-foreground">{r.diffText}</span>
                                        ) : null}
                                    </td>
                                </tr>
                                {/* 2026-12-31 用户：详情就在行下展开（不再放到页尾，隔着几百行看不方便） */}
                                {selectedId === r.id ? (
                                    <tr
                                        data-testid={`request-detail-row-${String(r.id)}`}
                                        className="border-b border-border/50 bg-muted/30"
                                    >
                                        <td colSpan={REQUEST_SORT_COLUMNS.length} className="px-2 py-2 align-top">
                                            {detail !== undefined && detail !== null && detail.row.id === r.id ? (
                                                <RequestDetail
                                                    row={detail.row}
                                                    rows={detail.turnRows}
                                                    selectedId={selectedId}
                                                    onSelect={onSelect}
                                                />
                                            ) : null}
                                        </td>
                                    </tr>
                                ) : null}
                            </React.Fragment>
                        ))}
                    </tbody>
                </table>
            </div>
            <Pager page={page} total={total} pageSize={REQUEST_PAGE_SIZE} onChange={onPageChange} />
        </>
    );
}
