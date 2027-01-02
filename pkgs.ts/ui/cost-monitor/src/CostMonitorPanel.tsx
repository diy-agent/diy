// CostMonitorPanel —— 花费分析页面主体（/cost/<scope>；#272 从弹窗改成普通 page）。
//
// 三档范围：当前会话（默认）/ 全部会话 / 全局助手（全局性对话单独一档）。
// 数据源（#272 性能优化）：**服务端过滤 + 聚合 + 分页**，前端不再持有全量逐请求行：
//   · /api/cost/overview —— 图表视图要的一切（KPI / 版本表 / 冷却分箱 / 几百~几千个图点，列式紧凑）
//   · /api/cost/requests —— 逐请求明细：服务端过滤/排序/分页（当前页 50 行，列式紧凑块）
//   · /api/cost/request  —— 选中行的详情（含同一轮各 step）
//   · /api/cost/backtest —— 回测 / 压缩效果 tab 的筛选版回测
//
// 页面结构（#272 重构：**图-first**）：
//   · 头部：档位 tab + 数据摘要 + 刷新；告警条 / 过滤条 / KPI 卡
//   · 视图切换：**图表**（默认）| 表格 | 回测 | 压缩效果
//      - 图表：① 时序（可拖时间窗） ② 三张剖面图（散点 / 归因流向 / 花费构成） + 选中请求详情
//      - 表格：版本维度 / 压缩记录 / 冷却时间（可折叠，默认收起）+ 逐请求明细（服务端分页 50 行）+ 请求详情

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

import {
    fetchCostOverview,
    fetchCostRequestDetail,
    fetchCostRequestsPage,
    type CostApiFilters,
    type DecodedCostOverview,
    type DecodedCostRequestDetail,
    type DecodedCostRequestsPage,
} from './api';
import { BacktestView, CompactionStatsView } from './analysis-extras';
import { GapCauseBars, GapHitChart } from './gap-charts';
import { CompositionChart, FlowChart, ScatterChart, TimeChart } from './charts';
import { TrendChart, WasteBucketBars } from './trend-charts';
import {
    ATTR_LABEL,
    CLASS_LABEL,
    CLASS_ORDER,
    CLASS_VAR,
    RESET_KIND_LABEL,
    RESET_KIND_ORDER,
    enrichRow,
    money,
    num,
    pct,
    rangeLabel,
    ratiosOfWaste,
    timeStr,
    type CostRow,
    type HighlightTarget,
    type ScatterRegion,
    type TrendUnit,
} from './derive';
import { Chip, KpiCard, RequestDetail, bugReportText } from './parts';
import {
    CollapsibleSection,
    CompactionsTable,
    GapTable,
    REQUEST_PAGE_SIZE,
    RequestsTable,
    VersionTable,
    type RequestSortKey,
} from './tables';
import type { CompactionBacktest, CostScope } from './types';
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
    const [overview, setOverview] = React.useState<DecodedCostOverview | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [pageLoading, setPageLoading] = React.useState(false);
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
    const [detail, setDetail] = React.useState<DecodedCostRequestDetail | null>(null);
    const [bugNoticeDismissed, setBugNoticeDismissed] = React.useState(false);
    const [sort, setSort] = React.useState<SortState>({ key: 'cost', dir: 'desc' });
    /** 高亮的分类（视觉层：点击分类数字 / 图例切换，**不**过滤数据） */
    const [highlight, setHighlight] = React.useState<HighlightTarget | null>(null);
    /** 视图：图-first（默认图，可切表） */
    const [view, setView] = React.useState<ViewMode>('chart');
    /** 趋势时间序列粒度（#272 u8）：按日（默认）/ 按小时 */
    const [trendUnit, setTrendUnit] = React.useState<TrendUnit>('day');
    /** 回测 tab 的筛选版数据（/api/cost/backtest，按当前筛选重算） */
    const [backtest, setBacktest] = React.useState<CompactionBacktest | undefined>(undefined);
    const [backtestLoading, setBacktestLoading] = React.useState(false);
    const [openVersion, setOpenVersion] = React.useState(false);
    const [openCompactions, setOpenCompactions] = React.useState(false);
    const [openGap, setOpenGap] = React.useState(false);
    /** 逐请求明细（服务端分页：当前页） */
    const [pageData, setPageData] = React.useState<DecodedCostRequestsPage | null>(null);
    const [reqPage, setReqPage] = React.useState(0);
    const [verPage, setVerPage] = React.useState(0);
    const [compPage, setCompPage] = React.useState(0);

    const changeScope = (next: CostScope): void => {
        if (scopeProp === undefined) setScopeState(next);
        onScopeChange?.(next);
    };
    const reload = (): void => {
        setTick((n) => n + 1);
    };

    const filters = React.useMemo<CostApiFilters>(
        () => ({ scope, chatId, globalChatId, provider, model, version, range, cat, region }),
        [scope, chatId, globalChatId, provider, model, version, range, cat, region],
    );

    // 总览：档位 / 筛选一变 → 服务端重新过滤 + 聚合（只回几百~几千个点）
    React.useEffect(() => {
        let alive = true;
        setLoading(true);
        setError(null);
        const f = fetchImpl ?? fetch;
        fetchCostOverview(f, filters)
            .then((body) => {
                if (!alive) return;
                setOverview(body);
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
    }, [filters, fetchImpl, tick]);

    // 换档位 / 换房间：把筛选、选中与分页清掉（原来的时间窗对新数据没意义）
    React.useEffect(() => {
        setProvider('');
        setModel('');
        setVersion(VERSION_CURRENT);
        setRange(null);
        setRegion(null);
        setCat(null);
        setSelectedId(null);
        setDetail(null);
        setBugNoticeDismissed(false);
        setSort({ key: 'cost', dir: 'desc' });
        setHighlight(null);
        setPageData(null);
        setVerPage(0);
        setCompPage(0);
        setOpenVersion(false);
        setOpenCompactions(false);
        setOpenGap(false);
    }, [scope, chatId]);

    const currentVersion = overview?.currentVersion;
    const providers = React.useMemo(() => overview?.providers ?? [], [overview]);
    const models = React.useMemo(() => overview?.models ?? [], [overview]);
    const versionKeys = React.useMemo(() => new Set(overview?.versionKeys ?? []), [overview]);

    // 数据变了以后旧过滤值可能不存在 → 清掉（回退会触发一次新总览请求）
    React.useEffect(() => {
        if (provider !== '' && overview !== null && !providers.includes(provider)) setProvider('');
    }, [providers, provider, overview]);
    React.useEffect(() => {
        if (model !== '' && overview !== null && !models.includes(model)) setModel('');
    }, [models, model, overview]);
    React.useEffect(() => {
        if (version === VERSION_CURRENT || version === VERSION_ALL || overview === null) return;
        // 当前版本即使还没请求（lab 快照 / 刚升级）也允许被显式选中
        if (version !== currentVersion && !versionKeys.has(version)) setVersion(VERSION_CURRENT);
    }, [versionKeys, version, currentVersion, overview]);

    const hasCurrentVersion = currentVersion !== undefined && currentVersion !== '';
    const currentHasData = hasCurrentVersion && versionKeys.has(currentVersion);
    const effectiveVersion = overview?.effectiveVersion ?? '';

    // 过滤变了 → 分页回到第一页（否则停在一个不存在的页上）
    React.useEffect(() => {
        setVerPage(0);
        setCompPage(0);
    }, [provider, model, version, range, cat, region]);

    // 换筛选 / 排序 / 页 → 只有表格视图才向服务端要当前页明细
    const reqSort = `${sort.key}:${sort.dir}`;
    React.useEffect(() => {
        if (view !== 'table' || overview === null) return;
        let alive = true;
        setPageLoading(true);
        const f = fetchImpl ?? fetch;
        fetchCostRequestsPage(
            f,
            filters,
            { sort: sort.key, dir: sort.dir, page: reqPage, pageSize: REQUEST_PAGE_SIZE },
            overview.chats,
        )
            .then((page) => {
                if (!alive) return;
                setPageData(page);
                setPageLoading(false);
            })
            .catch(() => {
                if (!alive) return;
                setPageData(null);
                setPageLoading(false);
            });
        return () => {
            alive = false;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [view, filters, reqSort, reqPage, fetchImpl, tick, overview?.generatedAt]);

    // 过滤变了 → 分页回到第一页
    React.useEffect(() => {
        setReqPage(0);
    }, [provider, model, version, range, cat, region]);

    // 选中行详情（服务端按 id 取：单条 + 同一轮各 step）
    React.useEffect(() => {
        if (selectedId === null || overview === null) {
            setDetail(null);
            return;
        }
        let alive = true;
        const f = fetchImpl ?? fetch;
        fetchCostRequestDetail(f, filters, selectedId, overview.chats)
            .then((d) => {
                if (!alive) return;
                setDetail(d);
            })
            .catch(() => {
                if (!alive) return;
                setDetail(null);
            });
        return () => {
            alive = false;
        };
    }, [selectedId, overview?.chats, filters, fetchImpl]);

    // 回测 / 压缩效果 tab 的数据：按当前筛选（档位 / 时段 / 供应商 / 模型 / 版本）向后端要回测。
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

    const nameById = React.useMemo(() => new Map((overview?.chats ?? []).map((c) => [c.id, c.name])), [overview]);
    const bugSampleRows = React.useMemo<CostRow[]>(
        () => (overview?.bug.sample ?? []).map((r) => enrichRow(r, nameById)),
        [overview, nameById],
    );

    const toggleSort = (key: RequestSortKey): void => {
        setReqPage(0);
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
    const selectedRow =
        selectedId !== null && detail !== null && detail.row.id === selectedId ? detail.row : null;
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
                    {overview === null
                        ? loading
                            ? '加载中…'
                            : ''
                        : `${num(overview.allCount)} 条逐请求记录 · ${num(overview.chats.length)} 个房间 · ${timeStr(
                              overview.timeBounds?.[0] ?? null,
                          )} → ${timeStr(overview.timeBounds?.[1] ?? null)} · 版本 ${
                              overview.currentVersion ?? '未知'
                          }${
                              overview.currentCommit && !(overview.currentVersion ?? '').includes(overview.currentCommit)
                                  ? ` · 构建 ${overview.currentCommit}`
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
                {overview !== null && overview.bug.count > 0 && !bugNoticeDismissed ? (
                    <div
                        data-testid="cost-bug-alert"
                        className="flex flex-wrap items-center gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive"
                    >
                        <CircleAlert className="size-4 shrink-0" />
                        <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="font-medium">
                                {scope === 'chat' ? '当前会话' : scope === 'global' ? '全局助手' : '全部会话'}检测到 {num(overview.bug.count)} 次「我们破坏缓存」（bug），多付 {money(overview.bug.wasted)}
                            </div>
                            <div className="text-destructive/80">
                                这是 diy 的 bug，不是你的用法问题：请先更新到最新版本再试；仍有就把报告发给开发者。
                                {overview.bug.historyCount > 0
                                    ? `（已按当前版本 ${overview.currentVersion ?? ''} 收敛，旧版本的 ${num(overview.bug.historyCount)} 次不再提示）`
                                    : null}
                            </div>
                        </div>
                        <Button
                            variant="outline"
                            size="xs"
                            className="border-destructive/40 text-destructive"
                            onClick={() => {
                                void navigator.clipboard?.writeText(
                                    bugReportText(
                                        {
                                            count: overview.bug.count,
                                            wasted: overview.bug.wasted,
                                            sample: bugSampleRows,
                                        },
                                        chatId,
                                        scope,
                                        overview.currentVersion,
                                        overview.currentCommit,
                                    ),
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
                        versions={overview?.versionStats ?? []}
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
                    {loading && overview === null ? (
                        <div className="py-16 text-center text-xs text-muted-foreground">加载中…</div>
                    ) : (overview?.timePoints.length ?? 0) === 0 ? (
                        <div className="py-16 text-center text-xs text-muted-foreground">
                            还没有带金额的请求（发一条消息再回来看）
                        </div>
                    ) : (
                        <TimeChart
                            rows={overview?.timePoints ?? []}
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
                        {CLASS_ORDER.filter((c) => (overview?.legendClasses ?? []).includes(c)).map((c) => (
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
                    <KpiCard label="时段内花费" value={money(overview?.kpis.cost ?? 0)} note={`${num(overview?.kpis.n ?? 0)} 次请求`} />
                    <KpiCard
                        label="多付（未命中部分）"
                        value={money(overview?.kpis.wasted ?? 0)}
                        note={`占 ${pct((overview?.kpis.cost ?? 0) > 0 ? (overview?.kpis.wasted ?? 0) / (overview?.kpis.cost ?? 1) : 0)} · 非完全命中 ${num(overview?.kpis.missCount ?? 0)} 次`}
                    />
                    <KpiCard
                        label="已知换段（合法）"
                        value={`${num(overview?.kpis.knownResetCount ?? 0)} 次`}
                        note={`${money(overview?.kpis.knownResetWasted ?? 0)} · ${kpiResetNote(overview?.kpis.knownResetByKind ?? {})}`}
                        testId="cost-hl-known-reset"
                        active={hlIs('attr', 'known-reset')}
                        onClick={() => toggleHighlight({ field: 'attr', value: 'known-reset' })}
                    />
                    <KpiCard
                        label="我们破坏缓存（bug）"
                        value={`${num(overview?.kpis.selfCount ?? 0)} 次`}
                        note={`${money(overview?.kpis.selfWasted ?? 0)}${
                            (overview?.kpis.selfHistoryCount ?? 0) > 0
                                ? ` · 历史版本 ${num(overview?.kpis.selfHistoryCount ?? 0)} 次不告警`
                                : ''
                        }`}
                        tone="danger"
                        testId="cost-hl-self"
                        active={hlIs('attr', 'self')}
                        onClick={() => toggleHighlight({ field: 'attr', value: 'self' })}
                    />
                    <KpiCard
                        label="服务商侧"
                        value={`${num(overview?.kpis.providerCount ?? 0)} 次`}
                        note={money(overview?.kpis.providerWasted ?? 0)}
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
                    <CompactionStatsView
                        segments={overview?.compactions ?? []}
                        backtest={backtest}
                    />
                ) : view === 'chart' ? (
                    <>
                        {/* #272 u8：未命中口径拆分 + 比例指标（当前筛选 / 时段）× 要求“费用异常”看服务器缓存过期 */}
                        <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                            <div className="mb-1 flex flex-wrap items-baseline gap-2">
                                <h3 className="text-xs font-medium">未命中口径拆分 · 正常未命中 vs 服务器缓存过期</h3>
                                <span className="text-xs text-muted-foreground">
                                    把「多付」拆成五桶（互斥）：正常未命中（持续工作每步增量）/ 服务器缓存过期（非命中 + 跨轮隔 ≥ TTL，短 TTL 外部浪费）/ 压缩换段 / 其它换段 / bug
                                </span>
                            </div>
                            <WasteBucketBars
                                stats={overview?.waste ?? []}
                                ratios={ratiosOfWaste(overview?.waste ?? [])}
                            />
                        </section>

                        {/* #272 u8：时间序列（日 / 时）—— 金额堆叠柱 + 比例折线；全局时间轴（时间窗不裁剪） */}
                        <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                            <div className="mb-1 flex flex-wrap items-center gap-2">
                                <h3 className="text-xs font-medium">趋势 · 按日 / 按小时</h3>
                                <span className="text-xs text-muted-foreground">
                                    金额堆叠（命中部分 + 未命中五桶）+ 比例折线（命中率 / 未命中占比 / 异常过期占比 / 压缩占比）· 全局时间轴（时间窗不裁剪）
                                </span>
                                <Tabs
                                    value={trendUnit}
                                    onValueChange={(v) => setTrendUnit(v === 'hour' ? 'hour' : 'day')}
                                >
                                    <TabsList>
                                        <TabsTrigger value="day" data-testid="cost-trend-day">
                                            按日
                                        </TabsTrigger>
                                        <TabsTrigger value="hour" data-testid="cost-trend-hour">
                                            按小时
                                        </TabsTrigger>
                                    </TabsList>
                                </Tabs>
                            </div>
                            <TrendChart
                                buckets={(trendUnit === 'hour' ? overview?.trend?.hourly : overview?.trend?.daily) ?? []}
                                unit={trendUnit}
                            />
                        </section>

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
                                    rows={overview?.scatterPoints ?? []}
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
                                <FlowChart
                                    agg={overview?.flow ?? { providers: [], classes: [], links: [] }}
                                    cat={cat}
                                    onCatChange={setCat}
                                    highlight={highlight}
                                />
                            </section>
                            <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                                <div className="mb-1">
                                    <h3 className="text-xs font-medium">②c 花费构成</h3>
                                    <p className="text-xs text-muted-foreground">
                                        按归因的金额（当前时间段）· 点柱→过滤下表
                                    </p>
                                </div>
                                <CompositionChart
                                    agg={overview?.composition ?? []}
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
                            <GapHitChart
                                points={overview?.gap.points ?? []}
                                bins={overview?.gap.bins ?? []}
                                attrCounts={overview?.gap.attrCounts ?? {}}
                                sameTurnCount={overview?.gap.sameTurnCount ?? 0}
                                noGap={overview?.gap.noGap ?? 0}
                                {...(overview?.gap.triggers === undefined
                                    ? {}
                                    : { triggers: overview.gap.triggers })}
                            />
                        </section>

                        <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                            <div className="mb-1">
                                <h3 className="text-xs font-medium">按间隔档 · 多付归因（钱花在哪）</h3>
                                <p className="text-xs text-muted-foreground">
                                    每档的多付（未命中多花的钱）拆成：隔久过期（provider）/ 前缀换段（压缩等）/ bug（self）；命中率/总花费见表格视图「冷却时间」表
                                </p>
                            </div>
                            <GapCauseBars data={overview?.gap.causes ?? []} />
                        </section>

                        {/* 选中请求详情（图视图里点中一个点就在下面展开） */}
                        {selectedRow === null ? null : (
                            <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                                <h3 className="mb-1 text-xs font-medium">选中请求 · 数据行</h3>
                                <RequestDetail
                                    row={selectedRow}
                                    rows={detail?.turnRows ?? []}
                                    selectedId={selectedId}
                                    onSelect={setSelectedId}
                                />
                            </section>
                        )}
                    </>
                ) : (
                    <>
                        {/* 版本维度（按请求当时的 app 版本聚合；2026-12-19 用户）— 折叠 + 分页 */}
                        <CollapsibleSection
                            title="版本维度 · 按 app 版本聚合"
                            hint="按各请求当时的 app 版本（agent_turn_requests.app_version）分组 · 点版本行→按版本过滤"
                            summary={`${num(overview?.versionStats.length ?? 0)} 个版本`}
                            open={openVersion}
                            onOpenChange={setOpenVersion}
                            testId="cost-by-version"
                        >
                            <VersionTable
                                versions={overview?.versionStats ?? []}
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
                            summary={`${num(overview?.compactions.length ?? 0)} 条`}
                            open={openCompactions}
                            onOpenChange={setOpenCompactions}
                            testId="cost-compactions"
                        >
                            <CompactionsTable
                                segments={overview?.compactions ?? []}
                                page={compPage}
                                onPageChange={setCompPage}
                            />
                        </CollapsibleSection>

                        {/* 冷却时间（两次请求的间隔）视角：看间隔越长是否命中率越低（服务商缓存过期） */}
                        <CollapsibleSection
                            title="冷却时间 · 两次请求的间隔"
                            hint="同一 bot 本次请求起始 − 上次请求起始 · 看间隔越长是否命中率越低（服务商缓存过期）/ 多付多少"
                            summary={`${num(overview?.gap.stats.length ?? 0)} 档`}
                            open={openGap}
                            onOpenChange={setOpenGap}
                            testId="cost-by-gap"
                        >
                            <GapTable
                                stats={overview?.gap.stats ?? []}
                                hlIs={hlIs}
                                toggleHighlight={toggleHighlight}
                            />
                        </CollapsibleSection>

                        {/* ③ 逐请求明细（服务端过滤 + 排序 + 分页） */}
                        <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                            <div className="mb-1 flex flex-wrap items-center gap-2">
                                <h3 className="text-xs font-medium">③ 逐请求明细</h3>
                                <span className="text-xs text-muted-foreground">
                                    {num(pageData?.total ?? overview?.filteredCount ?? 0)} 条 · 点列头排序（默认花费降序）· 每页 50 行 · 点行看详情
                                    {pageLoading ? ' · 加载中…' : ''}
                                </span>
                            </div>
                            <RequestsTable
                                rows={pageData?.rows ?? []}
                                total={pageData?.total ?? overview?.filteredCount ?? 0}
                                detail={detail}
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
