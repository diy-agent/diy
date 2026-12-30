// CostMonitorPanel —— 花费分析页面主体（/cost/<scope>；#272 从弹窗改成普通 page）。
//
// 三档范围：当前会话（默认）/ 全部会话 / 全局助手（全局性对话单独一档）。
// 当前会话对应 `/api/cost/analysis?scope=chat`；全部会话与全局助手都拉 scope=all，
// 后者的请求行在本地按 chatId === globalChatId 过滤。
//
// 页面结构（#272 重构：**图-first**）：
//   · 头部：档位 tab + 数据摘要 + 刷新；告警条 / 过滤条 / KPI 卡
//   · 视图切换：**图表**（默认）| 表格
//      - 图表：① 时序（可拖时间窗） ② 三张剖面图（散点 / 归因流向 / 花费构成） + 选中请求详情
//      - 表格：版本维度 / 压缩记录 / 冷却时间（可折叠，默认收起）+ 逐请求明细（分页 50 行）+ 请求详情
//   · 长表只在表格视图里算（useMemo 条件），折叠区展开才渲染行 —— 避免几百行一次性上屏导致页面卡死。

import { CircleAlert, RefreshCw, X } from 'lucide-react';
import * as React from 'react';

import {
    Button,
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
    Tabs,
    TabsList,
    TabsTrigger,
    cn,
} from '@diy-agent/ui-shadcn';

import { BacktestView, CompactionStatsView } from './analysis-extras';
import { GapBucketBars, GapCauseBars, GapHitChart } from './gap-charts';
import { CompositionChart, FlowChart, ScatterChart, TimeChart } from './charts';
import {
    ATTR_LABEL,
    CLASS_LABEL,
    CLASS_ORDER,
    CLASS_VAR,
    RESET_KIND_LABEL,
    RESET_KIND_ORDER,
    aggregateByGap,
    aggregateByVersion,
    enrichRows,
    filterRows,
    kpisOf,
    money,
    num,
    pct,
    rangeLabel,
    selectRows,
    timeStr,
    versionKeyOf,
    type CostRow,
    type GapBucketStat,
    type HighlightTarget,
    type ScatterRegion,
} from './derive';
import { Chip, KpiCard, RequestDetail, bugReportText } from './parts';
import {
    CollapsibleSection,
    CompactionsTable,
    GapTable,
    RequestsTable,
    VersionTable,
    requestSortValue,
    type RequestSortKey,
    type SegWithCompaction,
} from './tables';
import type { CompactionBacktest, CostAnalysisData, CostScope, CostVersionStat } from './types';
import { VERSION_ALL, VERSION_CURRENT, VersionFilter } from './version-filter';

export interface CostMonitorPanelProps {
    /** 当前房间 id（本会话档位用它过滤） */
    chatId: string;
    /** 初始档位（缺省 chat） */
    initialScope?: CostScope;
    /**
     * 受控档位（页面用它把 tab 切换接到地址上：切 tab = 导航，可后退 / 可刷新 / 可贴链接）。
     * 给了就用它；不给面板自己存状态（单测 / 旧调用方式）。
     */
    scope?: CostScope;
    onScopeChange?: (scope: CostScope) => void;
    /** 全局助手（全局性对话）的 chatId（缺省 `page-assistant`） */
    globalChatId?: string;
    /** 覆盖 fetch（测试用） */
    fetchImpl?: typeof fetch;
    className?: string;
    /** 提供时在头部显示关闭按钮（兼容旧调用；页面模式不传） */
    onClose?: () => void;
}

/** 全局助手会话 id（与 apps/diy/server 的 PAGE_ASSISTANT_CHAT_ID 一致） */
const DEFAULT_GLOBAL_CHAT_ID = 'page-assistant';

type ViewMode = 'chart' | 'table' | 'backtest' | 'stats';

type SortState = { key: RequestSortKey; dir: 'asc' | 'desc' };

interface CatFilter {
    readonly field: 'attr' | 'provider' | 'class';
    readonly value: string;
}

export function CostMonitorPanel({
    chatId,
    initialScope = 'chat',
    scope: scopeProp,
    onScopeChange,
    globalChatId = DEFAULT_GLOBAL_CHAT_ID,
    fetchImpl,
    className,
    onClose,
}: CostMonitorPanelProps): React.ReactNode {
    const [scopeState, setScopeState] = React.useState<CostScope>(initialScope);
    const scope = scopeProp ?? scopeState;
    const [data, setData] = React.useState<CostAnalysisData | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState<string | null>(null);
    const [tick, setTick] = React.useState(0);
    const [provider, setProvider] = React.useState('');
    const [model, setModel] = React.useState('');
    /** 版本筛选：默认当前版本（VERSION_CURRENT）；VERSION_ALL = 全部（重，二次确认）；其它 = 具体版本 key */
    const [version, setVersion] = React.useState<string>(VERSION_CURRENT);
    const [range, setRange] = React.useState<readonly [number, number] | null>(null);
    const [region, setRegion] = React.useState<ScatterRegion | null>(null);
    const [cat, setCat] = React.useState<CatFilter | null>(null);
    const [selectedId, setSelectedId] = React.useState<number | null>(null);
    const [bugNoticeDismissed, setBugNoticeDismissed] = React.useState(false);
    const [sort, setSort] = React.useState<SortState>({ key: 'cost', dir: 'desc' });
    /** 高亮的分类（视觉层：点击分类数字 / 图例切换，**不**过滤数据） */
    const [highlight, setHighlight] = React.useState<HighlightTarget | null>(null);
    /** 视图：图-first（默认图，可切表） */
    const [view, setView] = React.useState<ViewMode>('chart');
    /** 表格视图里的收折状态（长表默认收起，不把页面撑成几百行） */
    /** 回测 tab 的筛选版数据（/api/cost/backtest，按当前筛选重算） */
    const [backtest, setBacktest] = React.useState<CompactionBacktest | undefined>(undefined);
    const [backtestLoading, setBacktestLoading] = React.useState(false);
    const [openVersion, setOpenVersion] = React.useState(false);
    const [openCompactions, setOpenCompactions] = React.useState(false);
    const [openGap, setOpenGap] = React.useState(false);
    /** 分页（长表不一次渲染完） */
    const [reqPage, setReqPage] = React.useState(0);
    const [verPage, setVerPage] = React.useState(0);
    const [compPage, setCompPage] = React.useState(0);

    const changeScope = (next: CostScope): void => {
        if (scopeProp === undefined) setScopeState(next);
        onScopeChange?.(next);
    };
    const reload = (): void => setTick((n) => n + 1);

    React.useEffect(() => {
        let alive = true;
        setLoading(true);
        setError(null);
        const f = fetchImpl ?? fetch;
        const url =
            scope === 'chat'
                ? `/api/cost/analysis?scope=chat&chat=${encodeURIComponent(chatId)}`
                : '/api/cost/analysis?scope=all';
        f(url, { headers: { accept: 'application/json' } })
            .then(async (res) => {
                if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
                return (await res.json()) as CostAnalysisData;
            })
            .then((body) => {
                if (!alive) return;
                setData(body);
                setLoading(false);
            })
            .catch((err: unknown) => {
                if (!alive) return;
                setError(err instanceof Error ? err.message : String(err));
                setLoading(false);
            });
        return () => {
            alive = false;
        };
    }, [scope, chatId, fetchImpl, tick]);

    // 换档位 / 换房间：把筛选、选中与分页清掉（原来的时间窗对新数据没意义）
    React.useEffect(() => {
        setProvider('');
        setModel('');
        setVersion(VERSION_CURRENT);
        setRange(null);
        setRegion(null);
        setCat(null);
        setSelectedId(null);
        setBugNoticeDismissed(false);
        setSort({ key: 'cost', dir: 'desc' });
        setHighlight(null);
        setReqPage(0);
        setVerPage(0);
        setCompPage(0);
        setOpenVersion(false);
        setOpenCompactions(false);
        setOpenGap(false);
    }, [scope, chatId]);

    // 过滤变了 → 分页回到第一页（否则停在一个不存在的页上）
    React.useEffect(() => {
        setReqPage(0);
        setVerPage(0);
        setCompPage(0);
    }, [provider, model, version, range, cat, region]);

    const rows = React.useMemo(() => {
        const all = enrichRows(data);
        return scope === 'global' ? all.filter((r) => r.chatId === globalChatId) : all;
    }, [data, scope, globalChatId]);
    const currentVersion = data?.currentVersion;
    const providers = React.useMemo(() => [...new Set(rows.map((r) => r.provider))].sort(), [rows]);
    const models = React.useMemo(
        () =>
            [...new Set(rows.filter((r) => provider === '' || r.provider === provider).map((r) => r.modelKey ?? ''))]
                .filter((m) => m !== '')
                .sort(),
        [rows, provider],
    );

    // 数据变了以后旧过滤值可能不存在 → 清掉
    React.useEffect(() => {
        if (provider !== '' && !providers.includes(provider)) setProvider('');
    }, [providers, provider]);
    React.useEffect(() => {
        if (model !== '' && !models.includes(model)) setModel('');
    }, [models, model]);
    const hasCurrentVersion = currentVersion !== undefined && currentVersion !== '';
    const versionKeys = React.useMemo(() => new Set(rows.map((r) => versionKeyOf(r.appVersion))), [rows]);
    /** 当前版本在本份数据里真的有请求（lab 快照 / 刚升级时可能还没当前版本的请求） */
    const currentHasData = hasCurrentVersion && versionKeys.has(currentVersion);
    /** 实际生效的版本 key（'' = 全部）：默认跟随当前版本；当前版本无数据时回落到全部版本 */
    const effectiveVersion =
        version === VERSION_CURRENT ? (currentHasData ? currentVersion : '') : version === VERSION_ALL ? '' : version;
    React.useEffect(() => {
        if (version === VERSION_CURRENT || version === VERSION_ALL) return;
        // 当前版本即使还没请求（lab 快照 / 刚升级）也允许被显式选中
        if (version !== currentVersion && !versionKeys.has(version)) setVersion(VERSION_CURRENT);
    }, [versionKeys, version, currentVersion]);

    const base = React.useMemo(
        () => filterRows(rows, { provider, model, version: effectiveVersion, range: null }),
        [rows, provider, model, effectiveVersion],
    );
    const inRange = React.useMemo(
        () => filterRows(rows, { provider, model, version: effectiveVersion, range }),
        [rows, provider, model, effectiveVersion, range],
    );
    // 点柱归类过滤（cat）：全局行级条件（KPI / 图表 / 表格都吃）
    const catRows = React.useMemo(() => selectRows(inRange, { cat, region: null }), [inRange, cat]);
    // 散点框选（region）只对**图表视图内容**起作用（2026-12-31 用户：散点只对本页面内容起作用）；
    // 散点图自身保持显示 inRange（不然框选后坐标轴缩放、框会跑进）。
    const chartRows = React.useMemo(() => selectRows(inRange, { cat, region }), [inRange, cat, region]);
    // 全局时序图（在 tab 上方）：不吃散点框选；也不套时段窗（要保留完整时间轴供圈选）
    const timeRows = React.useMemo(() => selectRows(base, { cat, region: null }), [base, cat]);

    // 压缩记录（按上下文段）：应用当前筛选 —— 档位 / 时段（压缩时刻）/ 供应商·模型·版本（看紧接压缩后的第一条请求）
    const compactionSegments = React.useMemo((): readonly SegWithCompaction[] => {
        const all = (data?.byContext ?? []).filter((s): s is SegWithCompaction => s.compaction !== null);
        const scoped = scope === 'global' ? all.filter((s) => s.chatId === globalChatId) : all;
        const hasAttr = provider !== '' || model !== '' || effectiveVersion !== '';
        let out = scoped;
        if (range !== null) {
            out = out.filter((s) => s.compaction.at >= range[0] && s.compaction.at <= range[1]);
        }
        if (hasAttr) {
            // (chatId, botId) → 按 at 排序的请求（二分找「压缩后第一条请求」= 压缩影响了哪次调用）
            const byBot = new Map<string, CostRow[]>();
            for (const r of rows) {
                const key = `${r.chatId}\u0000${r.botId}`;
                const list = byBot.get(key);
                if (list === undefined) byBot.set(key, [r]);
                else list.push(r);
            }
            for (const list of byBot.values()) list.sort((a, b) => a.at - b.at);
            const anchorOf = (seg: SegWithCompaction): CostRow | undefined => {
                const list = byBot.get(`${seg.chatId}\u0000${seg.botId}`);
                if (list === undefined || list.length === 0) return undefined;
                let lo = 0;
                let hi = list.length;
                const t = seg.compaction.at;
                while (lo < hi) {
                    const mid = (lo + hi) >> 1;
                    if (list[mid]!.at >= t) hi = mid;
                    else lo = mid + 1;
                }
                return list[lo] ?? list[list.length - 1];
            };
            out = out.filter((seg) => {
                const a = anchorOf(seg);
                if (a === undefined) return false;
                if (provider !== '' && a.provider !== provider) return false;
                if (model !== '' && a.modelKey !== model) return false;
                if (effectiveVersion !== '' && versionKeyOf(a.appVersion) !== effectiveVersion) return false;
                return true;
            });
        }
        return [...out].sort((a, b) => b.compaction.at - a.compaction.at);
    }, [data, scope, globalChatId, provider, model, effectiveVersion, range, rows]);
    // 回测 / 压缩效果 tab 的数据：按当前筛选（档位 / 时段 / 供应商 / 模型 / 版本）向后端要回测。
    // 主分析返回的 data.backtest 是不带筛选的全量，这里筛了就要重算（后端 readCostAnalysis 有缓存，只重跑回测）。
    React.useEffect(() => {
        if (view !== 'backtest' && view !== 'stats') return;
        let alive = true;
        const q = new URLSearchParams();
        if (scope === 'chat') {
            q.set('scope', 'chat');
            q.set('chat', chatId);
        } else if (scope === 'global') {
            q.set('scope', 'chat');
            q.set('chat', globalChatId);
        } else {
            q.set('scope', 'all');
        }
        if (provider !== '') q.set('provider', provider);
        if (model !== '') q.set('model', model);
        if (effectiveVersion !== '') q.set('version', effectiveVersion);
        if (range !== null) {
            q.set('from', String(range[0]));
            q.set('to', String(range[1]));
        }
        setBacktestLoading(true);
        const f = fetchImpl ?? fetch;
        f(`/api/cost/backtest?${q.toString()}`, { headers: { accept: 'application/json' } })
            .then(async (res) => {
                if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
                return (await res.json()) as { backtest?: CompactionBacktest };
            })
            .then((body) => {
                if (!alive) return;
                setBacktest(body.backtest);
                setBacktestLoading(false);
            })
            .catch(() => {
                if (!alive) return;
                setBacktest(undefined);
                setBacktestLoading(false);
            });
        return () => {
            alive = false;
        };
    }, [view, scope, chatId, globalChatId, provider, model, effectiveVersion, range, fetchImpl, tick]);
    const kpis = React.useMemo(
        () => kpisOf(catRows, currentVersion === undefined ? {} : { currentVersion }),
        [catRows, currentVersion],
    );
    // 告警：我们破坏了缓存前缀（bug）—— 按整份范围算（不受时间窗/筛选遮蔽，免得清掉时间窗就看不见告警）；
    // 有 currentVersion 时**只报当前版本**的（2026-12-19 用户：升级后旧版本的 bug 不再持续提示）
    const bugRows = React.useMemo(
        () => rows.filter((r) => r.attr === 'self' && (currentVersion === undefined || r.appVersion === currentVersion)),
        [rows, currentVersion],
    );
    const bugWasted = React.useMemo(() => bugRows.reduce((a, r) => a + (r.wasted ?? 0), 0), [bugRows]);
    const historyBugRows = React.useMemo(
        () =>
            currentVersion === undefined
                ? []
                : rows.filter((r) => r.attr === 'self' && r.appVersion !== currentVersion),
        [rows, currentVersion],
    );

    // 版本表（版本筛选器的下拉表格 + 表格视图的版本维度共用）：当前供应商/模型/时间窗下的全部版本
    const versionStats = React.useMemo((): readonly CostVersionStat[] => {
        if (
            provider === '' &&
            model === '' &&
            range === null &&
            data?.byVersion !== undefined &&
            data.byVersion.length > 0
        ) {
            return data.byVersion;
        }
        const versionRows = filterRows(rows, { provider, model, range });
        return aggregateByVersion(versionRows, currentVersion === undefined ? {} : { currentVersion });
    }, [rows, provider, model, range, data, currentVersion]);

    /**
     * 表格视图的聚合（版本维度 / 压缩记录 / 冷却时间 / 逐请求明细）。
     * **只在表格视图里算** —— 图视图不需要这几张长表，没必要在每次高亮/选中时重算几百行。
     */
    const tableData = React.useMemo((): {
        versions: readonly CostVersionStat[];
        compactionSegments: readonly SegWithCompaction[];
        gapStats: readonly GapBucketStat[];
        tableRows: readonly CostRow[];
    } | null => {
        if (view !== 'table') return null;
        const gapStats = aggregateByGap(catRows).filter((s) => s.n > 0);
        return { versions: versionStats, compactionSegments, gapStats, tableRows: catRows };
    }, [view, versionStats, compactionSegments, catRows]);

    const sortedTableRows = React.useMemo(() => {
        if (tableData === null) return [];
        const mul = sort.dir === 'asc' ? 1 : -1;
        return tableData.tableRows.slice().sort((a, b) => {
            const av = requestSortValue(a, sort.key);
            const bv = requestSortValue(b, sort.key);
            const cmp = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv), 'zh');
            return cmp !== 0 ? cmp * mul : a.id - b.id;
        });
    }, [tableData, sort]);

    const toggleSort = (key: RequestSortKey): void => {
        setSort((cur) => {
            if (cur.key === key) return { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' };
            // 数值列默认从大到小（先看贵的/多的）；文本列从 A→Z
            return { key, dir: key === 'chatName' || key === 'provider' || key === 'appVersion' || key === 'attr' ? 'asc' : 'desc' };
        });
    };
    const hlIs = (field: HighlightTarget['field'], value: string): boolean =>
        highlight !== null && highlight.field === field && highlight.value === value;
    const toggleHighlight = (target: HighlightTarget): void => {
        setHighlight((cur) =>
            cur !== null && cur.field === target.field && cur.value === target.value ? null : target,
        );
    };
    const selected = React.useMemo(
        () => (selectedId === null ? null : (rows.find((r) => r.id === selectedId) ?? null)),
        [rows, selectedId],
    );
    const clearSelection = (): void => {
        setRegion(null);
        setCat(null);
    };

    return (
        <div className={cn('flex h-full min-h-0 w-full min-w-0 flex-1 flex-col bg-background text-foreground', className)} data-testid="cost-monitor">
            {/* 标题 + 三档切换 */}
            <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
                <h2 className="text-sm font-medium">花费分析</h2>
                <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground tabular-nums">
                    {data === null
                        ? loading
                            ? '加载中…'
                            : ''
                        : `${num(rows.length)} 条逐请求记录 · ${num(data.chats.length)} 个房间 · ${timeStr(
                              rows[0]?.at ?? null,
                          )} → ${timeStr(rows[rows.length - 1]?.at ?? null)} · 版本 ${
                              data.currentVersion ?? '未知'
                          }${
                              data.currentCommit && !(data.currentVersion ?? '').includes(data.currentCommit)
                                  ? ` · 构建 ${data.currentCommit}`
                                  : ''
                          }`}
                </span>
                <Button variant="ghost" size="icon-xs" onClick={reload} title="重新拉取数据" aria-label="刷新">
                    <RefreshCw className={loading ? 'animate-spin' : ''} />
                </Button>
                {onClose === undefined ? null : (
                    <Button variant="ghost" size="icon-xs" onClick={onClose} title="关闭花费分析" aria-label="关闭花费分析">
                        <X className="size-3" />
                    </Button>
                )}
            </header>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-3 py-2">
                {/* 告警：我们的 bug → 红条 + 复制报告 / 更新版本提示（用户 2026-12-18） */}
                {bugRows.length > 0 && !bugNoticeDismissed ? (
                    <div
                        data-testid="cost-bug-alert"
                        className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                        <CircleAlert className="size-4 shrink-0" />
                        <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="font-medium">
                                {scope === 'chat' ? '当前会话' : scope === 'global' ? '全局助手' : '全部会话'}检测到 {num(bugRows.length)} 次「我们破坏缓存」（bug），多付 {money(bugWasted)}
                            </div>
                            <div className="text-destructive/80">
                                这是 diy 的 bug，不是你的用法问题：请先更新到最新版本再试；仍有就把报告发给开发者。
                                {historyBugRows.length > 0
                                    ? `（已按当前版本 ${currentVersion ?? ''} 收敛，旧版本的 ${num(historyBugRows.length)} 次不再提示）`
                                    : null}
                            </div>
                        </div>
                        <Button
                            variant="outline"
                            size="xs"
                            className="border-destructive/40 text-destructive"
                            onClick={() => {
                                void navigator.clipboard?.writeText(
                                    bugReportText(bugRows, chatId, scope, currentVersion, data?.currentCommit),
                                );
                            }}
                        >
                            复制 bug 报告
                        </Button>
                        <Button variant="ghost" size="xs" onClick={() => setBugNoticeDismissed(true)}>
                            知道了
                        </Button>
                    </div>
                ) : null}

                {error !== null ? (
                    <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                        读取花费数据失败：{error}
                    </div>
                ) : null}

                {/* 过滤器 + 视图切换 */}
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    {/* 2026-12-31 用户：当前会话/全部会话/全局助手 与供应商/模型/版本同级（默认当前会话） */}
                    <Tabs
                        value={scope}
                        onValueChange={(value) => changeScope(value === 'all' ? 'all' : value === 'global' ? 'global' : 'chat')}
                    >
                        <TabsList>
                            <TabsTrigger value="chat">当前会话</TabsTrigger>
                            <TabsTrigger value="all">全部会话</TabsTrigger>
                            <TabsTrigger value="global">全局助手</TabsTrigger>
                        </TabsList>
                    </Tabs>
                    <Select
                        items={[{ value: '__all', label: '全部供应商' }, ...providers.map((p) => ({ value: p, label: p }))]}
                        value={provider === '' ? '__all' : provider}
                        onValueChange={(next) => {
                            setProvider(String(next) === '__all' ? '' : String(next));
                            setRange(null);
                            clearSelection();
                            setSelectedId(null);
                        }}
                    >
                        <SelectTrigger size="sm" className="w-36" aria-label="供应商过滤">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="__all">全部供应商</SelectItem>
                            {providers.map((p) => (
                                <SelectItem key={p} value={p}>
                                    {p}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <Select
                        items={[
                            { value: '__all', label: '全部模型' },
                            ...models.map((m) => ({ value: m, label: m.replace(/^[^/]*\//, '') })),
                        ]}
                        value={model === '' ? '__all' : model}
                        onValueChange={(next) => {
                            setModel(String(next) === '__all' ? '' : String(next));
                            setRange(null);
                            clearSelection();
                            setSelectedId(null);
                        }}
                    >
                        <SelectTrigger size="sm" className="w-44" aria-label="模型过滤">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            <SelectItem value="__all">全部模型</SelectItem>
                            {models.map((m) => (
                                <SelectItem key={m} value={m}>
                                    {m.replace(/^[^/]*\//, '')}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <VersionFilter
                        value={version}
                        {...(currentVersion === undefined ? {} : { currentVersion })}
                        currentHasData={currentHasData}
                        versions={versionStats}
                        onSelect={(next) => {
                            setVersion(next);
                            setRange(null);
                            clearSelection();
                            setSelectedId(null);
                        }}
                    />
                    {range !== null ? (
                        <Chip
                            text={`时间窗：${rangeLabel(range)}`}
                            onClear={() => {
                                setRange(null);
                                setSelectedId(null);
                            }}
                        />
                    ) : null}
                    {region !== null ? (
                        <Chip
                            text={`框选：命中率 ${pct(region.x0)}–${pct(region.x1)} · 花费 ${money(region.y0)}–${money(
                                region.y1,
                            )}`}
                            onClear={() => setRegion(null)}
                        />
                    ) : null}
                    {cat !== null ? (
                        <Chip
                            text={`筛选：${
                                cat.field === 'attr'
                                    ? (ATTR_LABEL[cat.value as keyof typeof ATTR_LABEL] ?? cat.value)
                                    : cat.field === 'class'
                                      ? (CLASS_LABEL[cat.value as keyof typeof CLASS_LABEL] ?? cat.value)
                                      : cat.value
                            }`}
                            onClear={() => setCat(null)}
                        />
                    ) : null}
                    {highlight !== null ? (
                        <Chip
                            text={`高亮：${
                                highlight.field === 'class'
                                    ? (CLASS_LABEL[highlight.value as keyof typeof CLASS_LABEL] ?? highlight.value)
                                    : (ATTR_LABEL[highlight.value as keyof typeof ATTR_LABEL] ?? highlight.value)
                            }`}
                            onClear={() => setHighlight(null)}
                        />
                    ) : null}
                </div>

                {/* ① 时序 */}
                <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                    <div className="mb-1 flex flex-wrap items-baseline gap-2">
                        <h3 className="text-xs font-medium">时序 · 每个请求的花费（全局时间窗 · 点列圈选）</h3>
                        <span className="text-xs text-muted-foreground">
                            拖动圈时间段（两端都能拖、窗内可平移），点空白清除；点 = 选中请求
                        </span>
                    </div>
                    {loading && data === null ? (
                        <div className="py-16 text-center text-xs text-muted-foreground">加载中…</div>
                    ) : base.length === 0 ? (
                        <div className="py-16 text-center text-xs text-muted-foreground">
                            还没有带金额的请求（发一条消息再回来看）
                        </div>
                    ) : (
                        <TimeChart
                            rows={timeRows}
                            range={range}
                            onRangeChange={(next) => {
                                setRange(next);
                                if (next === null) setSelectedId(null);
                            }}
                            selectedId={selectedId}
                            onSelect={setSelectedId}
                            highlight={highlight}
                        />
                    )}
                    <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                        {CLASS_ORDER.filter((c) => base.some((r) => r.cls === c)).map((c) => (
                            <span key={c} className="inline-flex items-center gap-1">
                                <i
                                    className="inline-block size-2 rounded-full"
                                    style={{ background: `var(${CLASS_VAR[c]})` }}
                                />
                                {CLASS_LABEL[c]}
                            </span>
                        ))}
                        <span className="ml-auto">虚线 = $0.05 高额线</span>
                    </div>
                </section>

                {/* KPI（按新能力分类：已知换段按语义拆开、bug 只认当前版本） */}
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
                    <KpiCard label="当前时间段" value={range === null ? '全段' : '已圈选'} note={rangeLabel(range)} />
                    <KpiCard label="时段内花费" value={money(kpis.cost)} note={`${num(kpis.n)} 次请求`} />
                    <KpiCard
                        label="多付（未命中部分）"
                        value={money(kpis.wasted)}
                        note={`占 ${pct(kpis.cost > 0 ? kpis.wasted / kpis.cost : 0)} · 非完全命中 ${num(kpis.missCount)} 次`}
                    />
                    <KpiCard
                        label="已知换段（合法）"
                        value={`${num(kpis.knownResetCount)} 次`}
                        note={`${money(kpis.knownResetWasted)} · ${kpiResetNote(kpis.knownResetByKind)}`}
                        testId="cost-hl-known-reset"
                        active={hlIs('attr', 'known-reset')}
                        onClick={() => toggleHighlight({ field: 'attr', value: 'known-reset' })}
                    />
                    <KpiCard
                        label="我们破坏缓存（bug）"
                        value={`${num(kpis.selfCount)} 次`}
                        note={`${money(kpis.selfWasted)}${
                            kpis.selfHistoryCount > 0 ? ` · 历史版本 ${num(kpis.selfHistoryCount)} 次不告警` : ''
                        }`}
                        tone="danger"
                        testId="cost-hl-self"
                        active={hlIs('attr', 'self')}
                        onClick={() => toggleHighlight({ field: 'attr', value: 'self' })}
                    />
                    <KpiCard
                        label="服务商侧"
                        value={`${num(kpis.providerCount)} 次`}
                        note={money(kpis.providerWasted)}
                        tone="warn"
                        testId="cost-hl-provider"
                        active={hlIs('attr', 'provider')}
                        onClick={() => toggleHighlight({ field: 'attr', value: 'provider' })}
                    />
                </div>

                {/* 视图切换：放到「当前时间段」KPI 行下面（2026-12-31 用户）；上面的筛选条件（全局）在各 tab 间保留 */}
                <Tabs
                    value={view}
                    onValueChange={(value) =>
                        setView(
                            value === 'table' || value === 'backtest' || value === 'stats' ? value : 'chart',
                        )
                    }
                >
                    <TabsList>
                        <TabsTrigger value="chart" data-testid="cost-view-chart">
                            图表
                        </TabsTrigger>
                        <TabsTrigger value="table" data-testid="cost-view-table">
                            表格
                        </TabsTrigger>
                        <TabsTrigger value="backtest" data-testid="cost-view-backtest">
                            回测
                        </TabsTrigger>
                        <TabsTrigger value="stats" data-testid="cost-view-stats">
                            压缩效果
                        </TabsTrigger>
                    </TabsList>
                </Tabs>

                {view === 'backtest' ? (
                    <BacktestView backtest={backtest} loading={loading || backtestLoading} />
                ) : view === 'stats' ? (
                    <CompactionStatsView segments={compactionSegments} backtest={backtest} />
                ) : view === 'chart' ? (
                    <>
                        {/* ② 剖面三图 */}
                        <div className="grid gap-3 lg:grid-cols-3">
                            <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                                <div className="mb-1">
                                    <h3 className="text-xs font-medium">②a 散点诊断</h3>
                                    <p className="text-xs text-muted-foreground">
                                        x=命中率 · y=花费 · 点一下点→详情；拖矩形→框选区域
                                    </p>
                                </div>
                                <ScatterChart
                                    rows={inRange}
                                    region={region}
                                    onRegionChange={setRegion}
                                    selectedId={selectedId}
                                    onSelect={setSelectedId}
                                    highlight={highlight}
                                />
                            </section>
                            <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                                <div className="mb-1">
                                    <h3 className="text-xs font-medium">②b 归因流向</h3>
                                    <p className="text-xs text-muted-foreground">
                                        供应商 → 归因（带宽=花费）· 点带/节点→按归因或供应商过滤
                                    </p>
                                </div>
                                <FlowChart rows={chartRows} cat={cat} onCatChange={setCat} highlight={highlight} />
                            </section>
                            <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                                <div className="mb-1">
                                    <h3 className="text-xs font-medium">②c 花费构成</h3>
                                    <p className="text-xs text-muted-foreground">
                                        按归因的金额（当前时间段）· 点柱→过滤下表
                                    </p>
                                </div>
                                <CompositionChart
                                    rows={chartRows}
                                    cat={cat}
                                    onCatChange={setCat}
                                    highlight={highlight}
                                    onHighlight={(cls) => toggleHighlight({ field: 'class', value: cls })}
                                />
                            </section>
                        </div>

                        {/* ③ 冷却时间 × 缓存（2026-12-31）：间隔(log) × 命中率散点 + log 分箱折线（TTL 断崖） */}
                        <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                            <div className="mb-1 flex flex-wrap items-baseline gap-2">
                                <h3 className="text-xs font-medium">③ 冷却时间 × 缓存</h3>
                                <span className="text-xs text-muted-foreground">
                                    距上条请求的间隔（log）× 命中率；颜色 = 归因（隔久过期 / 前缀换段 / bug）；折线 = token 加权命中率
                                </span>
                            </div>
                            <GapHitChart rows={catRows} />
                        </section>

                        <div className="grid gap-3 lg:grid-cols-2">
                            <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                                <div className="mb-1">
                                    <h3 className="text-xs font-medium">按间隔档 · 命中率 / 多付</h3>
                                    <p className="text-xs text-muted-foreground">同轮内 / &lt;5m / 5–15 / 15–60 / ≥60 / 首条（同表格视图冷却时间表）</p>
                                </div>
                                <GapBucketBars rows={catRows} />
                            </section>
                            <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                                <div className="mb-1">
                                    <h3 className="text-xs font-medium">按间隔档 · 多付归因（钱花在哪）</h3>
                                    <p className="text-xs text-muted-foreground">每档的多付拆成：隔久过期（provider）/ 前缀换段（压缩等）/ bug（self）</p>
                                </div>
                                <GapCauseBars rows={catRows} />
                            </section>
                        </div>

                        {/* 选中请求详情（图视图里点中一个点就在下面展开） */}
                        {selected === null ? null : (
                            <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                                <h3 className="mb-1 text-xs font-medium">选中请求 · 数据行</h3>
                                <RequestDetail row={selected} rows={rows} selectedId={selectedId} onSelect={setSelectedId} />
                            </section>
                        )}
                    </>
                ) : (
                    <>
                        {/* 版本维度（按请求当时的 app 版本聚合；2026-12-19 用户）— 折叠 + 分页 */}
                        <CollapsibleSection
                            title="版本维度 · 按 app 版本聚合"
                            hint="按各请求当时的 app 版本（agent_turn_requests.app_version）分组 · 点版本行→按版本过滤"
                            summary={`${num(tableData?.versions.length ?? 0)} 个版本`}
                            open={openVersion}
                            onOpenChange={setOpenVersion}
                            testId="cost-by-version"
                        >
                            <VersionTable
                                versions={tableData?.versions ?? []}
                                {...(currentVersion === undefined ? {} : { currentVersion })}
                                activeVersion={effectiveVersion}
                                onSelectVersion={(key) => {
                                    setVersion(key === '' ? VERSION_CURRENT : key);
                                    setRange(null);
                                    clearSelection();
                                    setSelectedId(null);
                                }}
                                hlIs={hlIs}
                                toggleHighlight={toggleHighlight}
                                page={verPage}
                                onPageChange={setVerPage}
                            />
                        </CollapsibleSection>

                        {/* 压缩记录（agent_context_compactions）：一眼看清每次压缩谁触发、压了多少、摘要花了多少 */}
                        <CollapsibleSection
                            title="压缩记录 · 按上下文段"
                            hint="每次压缩 = 关一个上下文段（agent_context_compactions）· 段花费 = 该段内请求之和"
                            summary={`${num(tableData?.compactionSegments.length ?? 0)} 条`}
                            open={openCompactions}
                            onOpenChange={setOpenCompactions}
                            testId="cost-compactions"
                        >
                            <CompactionsTable
                                segments={tableData?.compactionSegments ?? []}
                                page={compPage}
                                onPageChange={setCompPage}
                            />
                        </CollapsibleSection>

                        {/* 冷却时间（两次请求的间隔）视角：看间隔越长是否命中率越低（服务商缓存过期） */}
                        <CollapsibleSection
                            title="冷却时间 · 两次请求的间隔"
                            hint="同一 bot 本次请求起始 − 上次请求起始 · 看间隔越长是否命中率越低（服务商缓存过期）/ 多付多少"
                            summary={`${num(tableData?.gapStats.length ?? 0)} 档`}
                            open={openGap}
                            onOpenChange={setOpenGap}
                            testId="cost-by-gap"
                        >
                            <GapTable
                                stats={tableData?.gapStats ?? []}
                                hlIs={hlIs}
                                toggleHighlight={toggleHighlight}
                            />
                        </CollapsibleSection>

                        {/* ③ 逐请求明细（分页 + 排序） */}
                        <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                            <div className="mb-1 flex flex-wrap items-center gap-2">
                                <h3 className="text-xs font-medium">③ 逐请求明细</h3>
                                <span className="text-xs text-muted-foreground">
                                    {num(sortedTableRows.length)} 条 · 点列头排序（默认花费降序）· 每页 50 行 · 点行看详情
                                </span>
                            </div>
                            <RequestsTable
                                rows={sortedTableRows}
                                selectedId={selectedId}
                                onSelect={setSelectedId}
                                sort={sort}
                                onToggleSort={toggleSort}
                                page={reqPage}
                                onPageChange={setReqPage}
                            />
                        </section>


                    </>
                )}
            </div>
        </div>
    );
}

/** KPI「已知换段（合法）」的 note：按语义拆分（只列 >0 的；没有就「无换段」） */
function kpiResetNote(byKind: Readonly<Record<string, number>>): string {
    const parts = RESET_KIND_ORDER.filter((k) => (byKind[k] ?? 0) > 0).map(
        (k) => `${RESET_KIND_LABEL[k]} ${String(byKind[k])}`,
    );
    return parts.length === 0 ? '无换段' : parts.join(' · ');
}
