// compact.tsx —— shadcn 皮肤的上下文占用 / 压缩面板（可复用，两种形态共用一份）。
//
//   · inline：直接嵌在侧栏 / 页面里（tokens / window / 百分比 + 「压缩上下文」按钮）；
//   · popover：聊天页输入框底栏的上下文 chip（圆环 + 百分比 + 弹出面板：占用行 / tab / 运行按钮）。
//
// 纯 props，不依赖 Provider：数据来自宿主（agent-ui 的 contextUsage / diy2 的 sessions）。
// 实体（entity-chat）与 demo（agent-demo）共用这一份 UI，不再各写一套。

import { Settings } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { Button, Popover, PopoverContent, PopoverTrigger, RadialProgress, Tabs, TabsList, TabsTrigger, cn } from '@diy-agent/ui-shadcn';

/** 一行上下文占用（popover 模式可多行：多 bot 会话） */
export interface CompactUsageRow {
    key: string;
    tokens: number;
    windowTokens?: number;
    turns?: number;
}

export interface CompactTab {
    id: string;
    label: string;
}

export interface CompactPanelProps {
    /** inline 模式：上下文占用 tokens（缺省 = 未知） */
    tokens?: number;
    /** inline 模式：模型窗口 tokens（缺省 = 不显示百分比） */
    windowTokens?: number;
    /** 轮次（可选；展示用） */
    turns?: number;
    /** popover 模式：多会话占用行（优先于 tokens/windowTokens） */
    rows?: readonly CompactUsageRow[];
    /** inline 模式：传了才显示「压缩上下文」按钮；点击调 onCompact(2) */
    onCompact?: (keepTurns?: number) => void | Promise<void>;
    /** 压缩进行中（按钮禁用） */
    busy?: boolean;
    className?: string;
    /** 形态：inline（缺省）= 侧栏内嵌面板；popover = 输入框底栏 chip */
    variant?: 'inline' | 'popover';
    /** popover 弹出方向（缺省 up） */
    side?: 'up' | 'down';
    /** popover 受控开关（宿主要在打开时拉数据用） */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** popover 操作区 tab（可选） */
    tabs?: readonly CompactTab[];
    tab?: string;
    onTabChange?: (id: string) => void;
    /** popover 操作区额外内容（滑条 / 预估 / 图表…由宿主提供） */
    children?: ReactNode;
    /** popover 底部主按钮（运行 / 清零…） */
    onRun?: () => void;
    runLabel?: string;
    runDisabled?: boolean;
    runTitle?: string;
    /** popover 提示文字（失败 / 说明） */
    note?: string | null;
    /** popover 右上角「压缩配置」入口 */
    onOpenSettings?: () => void;
    /** 无会话时的空态文案 */
    emptyText?: string;
}

function pctOf(tokens: number | undefined, windowTokens: number | undefined): number | undefined {
    if (tokens === undefined || windowTokens === undefined || windowTokens <= 0) return undefined;
    return Math.max(0, Math.min(100, Math.round((tokens / windowTokens) * 100)));
}

/** 占用比例 → 三档色（DESIGN §1 的状态色：常规 / 接近阈值 / 超限） */
function toneOf(ratio: number): 'primary' | 'amber' | 'destructive' {
    if (ratio >= 0.95) return 'destructive';
    if (ratio >= 0.8) return 'amber';
    return 'primary';
}

function fmt(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** 一行占用信息：圆环 + 百分比 + 轮次 / tokens */
function UsageRow({ row }: { row: CompactUsageRow }): ReactNode {
    const ratio = row.windowTokens === undefined || row.windowTokens === 0 ? undefined : row.tokens / row.windowTokens;
    const pct = ratio === undefined ? undefined : Math.round(ratio * 100);
    return (
        <div className="flex items-center gap-2 text-xs" data-compact-row={row.key}>
            <RadialProgress
                value={pct === undefined ? null : Math.min(100, pct)}
                {...(ratio === undefined ? {} : { tone: toneOf(ratio) })}
                label={`上下文占用 ${pct === undefined ? '未知' : `${pct}%`}`}
            />
            <span className="w-9 shrink-0 text-right tabular-nums text-muted-foreground">
                {pct === undefined ? '—' : `${String(pct)}%`}
            </span>
            <span
                className="min-w-0 flex-1 truncate tabular-nums text-muted-foreground"
                title={
                    row.windowTokens === undefined
                        ? `${String(row.tokens)} tok（窗口未知）`
                        : `${String(row.tokens)} / ${String(row.windowTokens)} tok`
                }
            >
                {row.turns === undefined ? '' : `${String(row.turns)} 轮 · `}
                {fmt(row.tokens)}
                {row.windowTokens === undefined ? '' : ` / ${fmt(row.windowTokens)}`}
            </span>
        </div>
    );
}

/** 上下文占用 + 压缩面板（inline / popover 两种形态） */
export function CompactPanel(props: CompactPanelProps): ReactNode {
    const variant = props.variant ?? 'inline';
    if (variant === 'popover') return <PopoverCompactPanel {...props} />;
    const { tokens, windowTokens, turns, onCompact, busy, className } = props;
    const pct = pctOf(tokens, windowTokens);
    return (
        <div
            className={cn('flex flex-wrap items-center gap-2 text-xs text-muted-foreground', className)}
            data-compact-panel
            data-tokens={tokens ?? ''}
        >
            {tokens === undefined ? (
                <span className="agent-compact-unknown">上下文未知</span>
            ) : (
                <span className="agent-compact-usage">
                    上下文占用 {tokens} / {windowTokens ?? '?'} tokens{pct === undefined ? '' : `（${String(pct)}%）`}
                    {turns === undefined ? '' : ` · ${String(turns)} 轮`}
                </span>
            )}
            {onCompact !== undefined ? (
                <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={busy === true}
                    onClick={() => void onCompact(2)}
                >
                    压缩上下文
                </Button>
            ) : null}
        </div>
    );
}

function PopoverCompactPanel(props: CompactPanelProps): ReactNode {
    const [innerOpen, setInnerOpen] = useState(false);
    const open = props.open ?? innerOpen;
    const setOpen = (next: boolean): void => {
        if (props.onOpenChange !== undefined) props.onOpenChange(next);
        else setInnerOpen(next);
    };
    const rows: readonly CompactUsageRow[] =
        props.rows ??
        (props.tokens === undefined
            ? []
            : [
                  {
                      key: 'default',
                      tokens: props.tokens,
                      ...(props.windowTokens === undefined ? {} : { windowTokens: props.windowTokens }),
                      ...(props.turns === undefined ? {} : { turns: props.turns }),
                  },
              ]);
    const first = rows[0];
    const ratio =
        first === undefined || first.windowTokens === undefined || first.windowTokens === 0
            ? undefined
            : first.tokens / first.windowTokens;
    const pct = ratio === undefined ? undefined : Math.round(ratio * 100);
    const tabs = props.tabs ?? [];
    const activeTab = props.tab ?? tabs[0]?.id ?? '';
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                render={
                    <Button
                        variant="outline"
                        size="xs"
                        title={
                            first === undefined
                                ? '上下文（还没有会话）'
                                : first.windowTokens === undefined
                                  ? `上下文 ${fmt(first.tokens)} tok（窗口未知）`
                                  : `上下文 ${fmt(first.tokens)} / ${fmt(first.windowTokens)} tok（${String(pct ?? 0)}%）`
                        }
                        className={cn('gap-1 text-muted-foreground', props.className)}
                    />
                }
            >
                <RadialProgress
                    value={pct === undefined ? null : Math.min(100, pct)}
                    {...(ratio === undefined ? {} : { tone: toneOf(ratio) })}
                    label={`上下文占用 ${pct === undefined ? '未知' : `${String(pct)}%`}`}
                />
                {pct === undefined ? '—' : `${String(pct)}%`}
            </PopoverTrigger>
            <PopoverContent side={props.side === 'down' ? 'bottom' : 'top'} align="start" className="w-85 p-0">
                {rows.length === 0 ? (
                    <p className="px-3 py-3 text-xs text-muted-foreground">
                        {props.emptyText ?? '还没有会话（发一条消息再回来看）'}
                    </p>
                ) : (
                    <>
                        <div className="flex items-start gap-2 px-3 py-2">
                            <div className="min-w-0 flex-1 space-y-1.5">
                                {rows.map((row) => (
                                    <UsageRow key={row.key} row={row} />
                                ))}
                            </div>
                            {props.onOpenSettings === undefined ? null : (
                                <Button
                                    variant="ghost"
                                    size="icon-xs"
                                    aria-label="压缩配置"
                                    title="压缩配置：到「设置 → 压缩」改默认保留轮次 / 触发线"
                                    onClick={() => {
                                        setOpen(false);
                                        props.onOpenSettings?.();
                                    }}
                                    className="shrink-0 text-muted-foreground"
                                >
                                    <Settings />
                                </Button>
                            )}
                        </div>
                        {tabs.length > 0 || props.children !== undefined || props.note != null ? (
                            <div className="min-h-48 border-t border-border px-3 py-2">
                                {tabs.length > 0 ? (
                                    <Tabs
                                        value={activeTab}
                                        onValueChange={(value) => props.onTabChange?.(String(value))}
                                    >
                                        <TabsList className="w-full">
                                            {tabs.map((item) => (
                                                <TabsTrigger key={item.id} value={item.id}>
                                                    {item.label}
                                                </TabsTrigger>
                                            ))}
                                        </TabsList>
                                    </Tabs>
                                ) : null}
                                {props.children}
                                {props.note != null && props.note !== '' ? (
                                    <p className="mt-2 text-xs text-muted-foreground">{props.note}</p>
                                ) : null}
                            </div>
                        ) : null}
                        {props.onRun !== undefined || props.onCompact !== undefined ? (
                            <div className="border-t border-border px-3 py-2">
                                <Button
                                    className="w-full"
                                    onClick={() => {
                                        setOpen(false);
                                        if (props.onRun !== undefined) props.onRun();
                                        else void props.onCompact?.();
                                    }}
                                    disabled={props.runDisabled === true || props.busy === true}
                                    {...(props.runTitle === undefined ? {} : { title: props.runTitle })}
                                >
                                    {props.runLabel ?? '运行'}
                                </Button>
                            </div>
                        ) : null}
                    </>
                )}
            </PopoverContent>
        </Popover>
    );
}
