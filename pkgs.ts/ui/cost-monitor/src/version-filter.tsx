// version-filter.tsx —— 版本全局筛选（与供应商 / 模型同一行）：点开是版本表格，点行选择。
//
// 2026-12-31 用户口径：
//   · 版本选择和供应商 / 模型放到一起做全局选项；
//   · 可展开为表格选择（一行一个版本：版本 / 请求数 / 花费 / 多付）；
//   · 默认选「当前版本」；
//   · 还有「全部」选项 —— 但全部要重算所有版本的图表 / 聚合，计算量大可能卡死 app，
//     所以选「全部」要二次确认（不默认、不误触）。

import * as React from 'react';

import { Button, Popover, PopoverContent, PopoverTrigger, cn } from '@diy-agent/ui-shadcn';

import { money, num, timeStr } from './derive';
import type { CostVersionStat } from './types';

/** 版本筛选值：VERSION_CURRENT = 跟随当前版本（默认）· VERSION_ALL = 全部（重）· 其它 = 具体版本 key（'__none' = 未记录） */
export const VERSION_CURRENT = '__current';
export const VERSION_ALL = '__all';

/** 把筛选值翻成触发按钮上的文字 */
export function versionFilterText(value: string, currentVersion?: string): string {
    if (value === VERSION_CURRENT) {
        return currentVersion === undefined || currentVersion === '' ? '全部版本' : `当前版本 ${currentVersion}`;
    }
    if (value === VERSION_ALL) return '全部版本';
    return value === '__none' ? '未记录' : value;
}

export function VersionFilter({
    value,
    currentVersion,
    currentHasData = true,
    versions,
    onSelect,
}: {
    value: string;
    currentVersion?: string;
    /** 当前版本在本份数据里有没有请求（没请求时「当前版本」回落到全部版本） */
    currentHasData?: boolean;
    versions: readonly CostVersionStat[];
    onSelect: (value: string) => void;
}): React.ReactNode {
    const [open, setOpen] = React.useState(false);
    /** 点了「全部」但还没确认（全部 = 重算所有版本，可能卡顿） */
    const [confirmAll, setConfirmAll] = React.useState(false);

    const hasCurrent = currentVersion !== undefined && currentVersion !== '';
    /** 当前版本能当默认值：得有这个版本而且它有请求（否则默认就是「全部」） */
    const currentDefaultable = hasCurrent && currentHasData;
    /** 当前生效的版本 key（用于高亮表格行；null = 全部） */
    const activeKey =
        value === VERSION_CURRENT
            ? currentDefaultable
                ? currentVersion
                : null
            : value === VERSION_ALL
              ? null
              : value;
    const isAll = value === VERSION_ALL || (value === VERSION_CURRENT && !currentDefaultable);

    const pick = (next: string): void => {
        onSelect(next);
        setConfirmAll(false);
        setOpen(false);
    };

    const label =
        value === VERSION_CURRENT && !currentDefaultable
            ? '全部版本（当前版本无请求）'
            : versionFilterText(value, currentVersion);

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (!next) setConfirmAll(false);
            }}
        >
            <PopoverTrigger
                render={
                    <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="max-w-64"
                        aria-label="版本过滤"
                        data-testid="cost-version-filter"
                        title="版本筛选（默认当前版本）"
                    />
                }
            >
                <span className="truncate font-mono text-xs">版本：{label}</span>
                <span className="text-muted-foreground">▾</span>
            </PopoverTrigger>
            <PopoverContent align="start" className="p-2" style={{ width: 'min(560px, 92vw)' }} aria-label="版本选择">
                <div className="mb-1 flex items-center justify-between gap-2 text-xs">
                    <span className="font-medium">版本 · 点行选择</span>
                    <span className="text-muted-foreground">默认当前版本</span>
                </div>

                {/* 全部（重） */}
                <div className="mb-1 border-b border-border pb-1">
                    <button
                        type="button"
                        data-testid="cost-version-option-all"
                        className={cn(
                            'flex w-full cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-left text-xs hover:bg-accent/60',
                            isAll && 'bg-accent font-medium',
                        )}
                        onClick={() => {
                            if (isAll) return;
                            setConfirmAll(true);
                        }}
                    >
                        <span className="font-mono">全部版本</span>
                        <span className="text-muted-foreground">所有版本合并看 · 计算量大，可能卡顿</span>
                        {isAll ? <span className="ml-auto text-xs text-muted-foreground">当前</span> : null}
                    </button>
                    {confirmAll && !isAll ? (
                        <div
                            data-testid="cost-version-all-confirm"
                            className="mt-1 flex flex-wrap items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1.5 text-xs text-amber-600"
                        >
                            <span className="min-w-0 flex-1">全部版本要重算所有版本的数据，计算量大，可能卡顿。</span>
                            <Button size="xs" onClick={() => pick(VERSION_ALL)}>
                                确定看全部
                            </Button>
                            <Button size="xs" variant="ghost" onClick={() => setConfirmAll(false)}>
                                取消
                            </Button>
                        </div>
                    ) : null}
                </div>

                {versions.length === 0 ? (
                    <div className="py-3 text-center text-xs text-muted-foreground">还没有版本数据</div>
                ) : (
                    <div className="max-h-72 overflow-auto">
                        <table className="w-full text-xs">
                            <thead className="text-muted-foreground">
                                <tr className="border-b border-border">
                                    <th className="px-1 py-1 text-left">版本</th>
                                    <th className="px-1 py-1 text-right">请求数</th>
                                    <th className="px-1 py-1 text-right">花费</th>
                                    <th className="px-1 py-1 text-right">多付</th>
                                </tr>
                            </thead>
                            <tbody>
                                {versions.map((v) => {
                                    const key = v.version ?? '__none';
                                    const isCurrent = v.version !== null && v.version === currentVersion;
                                    const isActive = activeKey === key;
                                    return (
                                        <tr
                                            key={key}
                                            data-testid={`cost-version-option-${key}`}
                                            title={
                                                v.firstAt === null
                                                    ? '还没有请求'
                                                    : `${timeStr(v.firstAt)} → ${timeStr(v.lastAt)}`
                                            }
                                            className={cn(
                                                'cursor-pointer border-b border-border/50 hover:bg-accent/60',
                                                // 只有真正被选中的行有选中底色；「当前版本」只用徽标标（不再冒充选中）
                                                isActive && 'bg-accent',
                                            )}
                                            // 点哪行就显式选哪个版本 key（包括当前版本；就算 0 请求也能选中，行为一致）
                                            onClick={() => pick(key)}
                                        >
                                            <td className="px-1 py-1">
                                                <span className={cn('font-mono', (isCurrent || isActive) && 'font-medium')}>
                                                    {v.version ?? '未记录'}
                                                </span>
                                                {isCurrent ? (
                                                    <span className="ml-1 inline-block rounded-full border border-border bg-muted px-1.5 py-px text-xs text-muted-foreground">
                                                        当前
                                                        {v.requests === 0 ? ' · 无请求' : ''}
                                                    </span>
                                                ) : null}
                                            </td>
                                            <td className="px-1 py-1 text-right tabular-nums">{num(v.requests)}</td>
                                            <td className="px-1 py-1 text-right tabular-nums">{money(v.cost)}</td>
                                            <td className="px-1 py-1 text-right tabular-nums">{money(v.wasted)}</td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>
                )}
            </PopoverContent>
        </Popover>
    );
}
