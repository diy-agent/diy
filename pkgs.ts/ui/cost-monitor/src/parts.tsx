// parts.tsx —— 花费分析面板的小部件：chip / KPI 卡 / 归因徽标 / 请求详情 / bug 报告文本。
//
// 从 CostMonitorPanel.tsx 拆出来（#272 页面重构时文件已经 1282 行，再往里面堆表格会变成没人愿意读的巨石）。

import { X } from 'lucide-react';
import * as React from 'react';

import { Button, cn } from '@diy-agent/ui-shadcn';

import {
    ATTR_LABEL,
    CLASS_LABEL,
    durationMsWords,
    durationWords,
    fullTime,
    money,
    money3,
    num,
    pct,
    sqlFor,
    type CostRow,
} from './derive';
import type { CostScope } from './types';

/** 过滤 chip（带清除按钮） */
export function Chip({ text, onClear }: { text: string; onClear: () => void }): React.ReactNode {
    return (
        <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            <span className="tabular-nums">{text}</span>
            <button
                type="button"
                className="inline-flex size-4 items-center justify-center rounded hover:bg-accent hover:text-foreground"
                aria-label={`清除 ${text}`}
                onClick={onClear}
            >
                <X className="size-3" />
            </button>
        </span>
    );
}

/** KPI 卡：给了 onClick 就变成可点击（点击分类数字 → 图上高亮该分类） */
export function KpiCard({
    label,
    value,
    note,
    tone = 'plain',
    onClick,
    active = false,
    testId,
}: {
    label: string;
    value: string;
    note: string;
    tone?: 'plain' | 'warn' | 'danger';
    onClick?: () => void;
    active?: boolean;
    testId?: string;
}): React.ReactNode {
    const cls = cn(
        'block w-full rounded-lg border border-border bg-card p-2',
        tone === 'warn' && 'border-amber-500/40',
        tone === 'danger' && 'border-destructive/40',
        active && 'ring-2 ring-ring',
        onClick !== undefined && 'cursor-pointer text-left hover:bg-accent/40',
    );
    // 用 span（button 的内容模型只允许 phrasing content，里面放 div 不合规范）
    const inner = (
        <>
            <span className="block text-xs text-muted-foreground">{label}</span>
            <span
                className={cn(
                    'block text-sm font-medium tabular-nums',
                    tone === 'warn' && 'text-amber-600',
                    tone === 'danger' && 'text-destructive',
                )}
            >
                {value}
            </span>
            <span className="block truncate text-xs text-muted-foreground tabular-nums">{note}</span>
        </>
    );
    return onClick === undefined ? (
        <div className={cls} data-testid={testId}>
            {inner}
        </div>
    ) : (
        <button type="button" className={cls} data-testid={testId} aria-pressed={active} onClick={onClick}>
            {inner}
        </button>
    );
}

/** 归因徽标（已知换段按语义细分显示） */
export function AttrPill({
    attr,
    resetKind,
}: {
    attr: CostRow['attr'];
    resetKind?: CostRow['resetKind'];
}): React.ReactNode {
    const cls =
        attr === 'hit'
            ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
            : attr === 'known-reset'
              ? 'border-muted-foreground/30 bg-muted text-muted-foreground'
              : attr === 'self'
                ? 'border-destructive/30 bg-destructive/10 text-destructive'
                : attr === 'provider'
                  ? 'border-amber-500/30 bg-amber-500/10 text-amber-500'
                  : 'border-border bg-muted text-muted-foreground';
    const label =
        attr === 'known-reset' ? CLASS_LABEL[`known-reset:${resetKind ?? 'other'}`] : ATTR_LABEL[attr];
    return <span className={cn('inline-block rounded-full border px-1.5 py-px text-xs', cls)}>{label}</span>;
}

/** 「复制 bug 报告」的正文：开发拿去定位用的最小信息集（chatId + 请求 id / turnId + 模型 + 时间） */
export function bugReportText(
    rows: readonly CostRow[],
    chatId: string,
    scope: CostScope,
    currentVersion?: string,
    currentCommit?: string,
): string {
    const sample = [...rows].sort((a, b) => b.cost - a.cost).slice(0, 20);
    const wasted = rows.reduce((a, r) => a + (r.wasted ?? 0), 0);
    const models = [...new Set(sample.map((r) => r.modelKey ?? '—'))].join(', ');
    return [
        '【diy 花费分析 · bug 报告】',
        `chatId: ${chatId}（范围：${scope === 'chat' ? '当前会话' : scope === 'global' ? '全局助手' : '全部会话'}）`,
        `app 版本: ${currentVersion ?? '未知'}${currentCommit === undefined ? '' : `（构建 ${currentCommit}）`}`,
        `「我们破坏缓存」次数: ${String(rows.length)}，多付: $${wasted.toFixed(4)}`,
        `请求 id: ${sample.map((r) => String(r.id)).join(', ')}`,
        `turnId: ${[...new Set(sample.map((r) => r.turnId))].join(', ')}`,
        `模型: ${models}`,
        `时间: ${sample
            .slice(0, 3)
            .map((r) => fullTime(r.at))
            .join(', ')}`,
    ].join('\n');
}

function DetailKv({ k, v, mono = false }: { k: string; v: string; mono?: boolean }): React.ReactNode {
    return (
        <div className="flex gap-2">
            <dt className="w-20 shrink-0 text-muted-foreground">{k}</dt>
            <dd className={cn('min-w-0 break-all', mono && 'font-mono')}>{v}</dd>
        </div>
    );
}

/** 一条请求的完整数据行（图视图 / 表格视图共用） */
export function RequestDetail({
    row,
    rows,
    selectedId,
    onSelect,
}: {
    row: CostRow;
    rows: readonly CostRow[];
    selectedId: number | null;
    onSelect: (id: number) => void;
}): React.ReactNode {
    const turnRows = rows
        .filter((x) => x.chatId === row.chatId && x.turn === row.turn)
        .sort((a, b) => a.step - b.step || a.id - b.id);
    const sql = sqlFor(row);
    const [copied, setCopied] = React.useState(false);

    const reason =
        row.hitKind === 'hit'
            ? `正常：缓存命中率 ${pct(row.hitRatio)}。${money3(row.cost)}。`
            : row.attr === 'known-reset'
              ? `已知换段（不算 bug）：本轮是 ${CLASS_LABEL[`known-reset:${row.resetKind ?? 'other'}`]} 导致的换段（${row.knownReset ?? ''}）→ 前缀合法地变了，新基线从这一步重算。第一处变化：${row.diffText || row.cmpState}。多付 ${money(row.wasted ?? 0)}。`
              : row.attr === 'self'
                ? `我们破坏了缓存前缀（bug）→ 整段按全价重算。第一处变化：${row.diffText || row.cmpState}（${row.cmpState}）。输入 ${num(row.inputTokens)} tokens；本该 ${money(row.hitCost ?? 0)}，多付 ${money(row.wasted ?? 0)}。`
                : row.attr === 'provider'
                  ? `服务商侧：本地前缀没变（messages 纯追加、tools 一致）却没给缓存。${row.sameTurn ? '同一轮内的下一步' : '跨轮（上一轮尾 → 这轮第一步）'}${row.gapMin === null ? '' : `，距上条请求 ${durationWords(row.gapMin)}`}。${money3(row.cost)}；本该 ${money(row.hitCost ?? 0)}，多付 ${money(row.wasted ?? 0)}。`
                  : '归因未知：content 仓里对齐不到上一条 manifest。';

    return (
        <div className="space-y-2 text-xs" data-testid="request-detail">
            <div
                className={cn(
                    'rounded-md border px-2 py-1.5',
                    row.hitKind === 'hit'
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-500'
                        : row.attr === 'known-reset'
                          ? 'border-muted-foreground/30 bg-muted text-muted-foreground'
                          : row.attr === 'self'
                            ? 'border-destructive/30 bg-destructive/10 text-destructive'
                            : row.attr === 'provider'
                              ? 'border-amber-500/30 bg-amber-500/10 text-amber-500'
                              : 'border-border bg-muted text-muted-foreground',
                )}
            >
                {reason}
            </div>
            <dl className="space-y-1">
                <DetailKv k="请求 id" v={`${String(row.id)}（agent_turn_requests.id）`} mono />
                <DetailKv k="chatId" v={`${row.chatId}（${row.chatName}）`} mono />
                <DetailKv
                    k="turnId"
                    v={`${row.turnId} · 第 ${String(row.turn)} 轮 · step ${String(row.step)}`}
                    mono
                />
                <DetailKv
                    k="时间 / 耗时"
                    v={`${fullTime(row.at)} · ${durationMsWords(row.durationMs)} · ${row.status}${
                        row.startedAt === undefined
                            ? ''
                            : ` · 起始 ${fullTime(row.startedAt)}${row.startedAtEstimated === true ? '（近似回填）' : ''}`
                    }`}
                />
                <DetailKv k="供应商 / 账号" v={`${row.provider} · ${row.account}`} />
                <DetailKv k="模型" v={row.modelKey ?? '—'} mono />
                <DetailKv k="app 版本" v={row.appVersion ?? '未记录'} mono />
                <DetailKv
                    k="token"
                    v={`输入 ${num(row.inputTokens)}（缓存读 ${num(row.cacheReadTokens)}） / 输出 ${num(row.outputTokens)}`}
                />
                <DetailKv
                    k="花费 / 多付"
                    v={`${money3(row.cost)}${row.wasted === null ? '' : ` · 多付 ${money(row.wasted)}`}`}
                />
                <DetailKv
                    k="归因"
                    v={`${row.attr === 'known-reset' ? CLASS_LABEL[`known-reset:${row.resetKind ?? 'other'}`] : ATTR_LABEL[row.attr]}${row.diffText === '' ? '' : ` · ${row.diffText}`}${
                        row.gapMin === null ? '' : ` · 距上条 ${durationWords(row.gapMin)}`
                    }${row.sameTurn ? ' · 同轮' : ' · 轮首'}`}
                />
            </dl>
            <div className="flex items-center justify-between">
                <span className="text-muted-foreground">给 agent 的查询串：</span>
                <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => {
                        void navigator.clipboard?.writeText(sql).then(() => {
                            setCopied(true);
                            setTimeout(() => setCopied(false), 1500);
                        });
                    }}
                >
                    {copied ? '已复制' : '复制 SQL'}
                </Button>
            </div>
            <pre className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs whitespace-pre-wrap">{sql}</pre>
            <div>
                同一轮（第 {String(row.turn)} 轮）共 {turnRows.length} 步，合计{' '}
                <span className="font-medium tabular-nums">
                    {money(turnRows.reduce((a, x) => a + x.cost, 0))}
                </span>
                ：
            </div>
            <div className="max-h-40 overflow-auto">
                <table className="w-full text-xs">
                    <thead className="text-muted-foreground">
                        <tr className="border-b border-border">
                            <th className="px-1 py-1 text-right">step</th>
                            <th className="px-1 py-1 text-right">input</th>
                            <th className="px-1 py-1 text-right">命中率</th>
                            <th className="px-1 py-1 text-right">花费</th>
                            <th className="px-1 py-1 text-left">归因</th>
                        </tr>
                    </thead>
                    <tbody>
                        {turnRows.map((x) => (
                            <tr
                                key={x.id}
                                className={cn(
                                    'cursor-pointer border-b border-border/50 hover:bg-accent/50',
                                    selectedId === x.id && 'bg-accent',
                                )}
                                onClick={() => onSelect(x.id)}
                            >
                                <td className="px-1 py-1 text-right tabular-nums">{x.step}</td>
                                <td className="px-1 py-1 text-right tabular-nums">{num(x.inputTokens)}</td>
                                <td className="px-1 py-1 text-right tabular-nums">{pct(x.hitRatio)}</td>
                                <td className="px-1 py-1 text-right tabular-nums">{money(x.cost)}</td>
                                <td className="px-1 py-1">
                                    {x.hitKind === 'hit' ? '' : <AttrPill attr={x.attr} resetKind={x.resetKind} />}
                                </td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );
}
