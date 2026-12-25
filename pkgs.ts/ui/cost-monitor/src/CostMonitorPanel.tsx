// CostMonitorPanel —— 花费分析面板（输入框花费指示器点开的半窗里挂这一个）。
//
// 三档范围（u68）：当前会话（默认）/ 全部会话 / 全局助手（全局性对话单独列一个 tab）。
// 当前会话对应 `/api/cost/analysis?scope=chat`；全部会话与全局助手都拉 scope=all，
// 后者的请求行在本地按 chatId === globalChatId 过滤。
// 分区（与 demo 的「一页流」一致）：
//   ① 时序（左右边可拖的时间窗） → ② 阶段剖面（散点框选 / 归因流向 / 花费构成）
//   → ③ 数据细节（关键请求表 + 请求数据行详情：request id / chatId / turnId + 查询 SQL）。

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

import { CompositionChart, FlowChart, ScatterChart, TimeChart } from './charts';
import {
    ATTR_LABEL,
    ATTR_ORDER,
    ATTR_VAR,
    CLASS_LABEL,
    CLASS_ORDER,
    CLASS_VAR,
    GAP_BUCKET_LABEL,
    RESET_KIND_LABEL,
    RESET_KIND_ORDER,
    aggregateByGap,
    aggregateByVersion,
    durationMsWords,
    durationWords,
    enrichRows,
    filterRows,
    fullTime,
    kpisOf,
    money,
    money3,
    num,
    pct,
    rangeLabel,
    selectRows,
    sqlFor,
    timeStr,
    versionKeyOf,
    type CostRow,
    type HighlightTarget,
    type ScatterRegion,
} from './derive';
import type { CostAnalysisData } from './types';

export interface CostMonitorPanelProps {
    /** 当前房间 id（本会话档位用它过滤） */
    chatId: string;
    /** 初始档位（缺省 chat） */
    initialScope?: Scope;
    /** 全局助手（全局性对话）的 chatId（缺省 `page-assistant`） */
    globalChatId?: string;
    /** 覆盖 fetch（测试用） */
    fetchImpl?: typeof fetch;
    className?: string;
    /** 提供时在头部显示关闭按钮（最大化弹层里用） */
    onClose?: () => void;
}

type Scope = 'chat' | 'all' | 'global';

/** 全局助手会话 id（与 apps/diy2/server 的 PAGE_ASSISTANT_CHAT_ID 一致） */
const DEFAULT_GLOBAL_CHAT_ID = 'page-assistant';

type SortKey =
    | 'at'
    | 'chatName'
    | 'provider'
    | 'appVersion'
    | 'step'
    | 'inputTokens'
    | 'hitRatio'
    | 'cost'
    | 'attr';

type SortValue = number | string;

/** ③ 关键请求表格的列（列头可点排序；align 决定表头/单元格对齐） */
const SORT_COLUMNS: ReadonlyArray<{ readonly key: SortKey; readonly label: string; readonly align: 'left' | 'right' }> = [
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
const SORT_TEXT_KEYS: ReadonlySet<SortKey> = new Set<SortKey>(['chatName', 'provider', 'appVersion', 'attr']);

function sortValue(r: CostRow, key: SortKey): SortValue {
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

interface CatFilter {
    readonly field: 'attr' | 'provider' | 'class';
    readonly value: string;
}

function Chip({ text, onClear }: { text: string; onClear: () => void }): React.ReactNode {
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

export function CostMonitorPanel({
    chatId,
    initialScope = 'chat',
    globalChatId = DEFAULT_GLOBAL_CHAT_ID,
    fetchImpl,
    className,
    onClose,
}: CostMonitorPanelProps): React.ReactNode {
    const [scope, setScope] = React.useState<Scope>(initialScope);
    const [data, setData] = React.useState<CostAnalysisData | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [error, setError] = React.useState<string | null>(null);
    const [tick, setTick] = React.useState(0);
    const [provider, setProvider] = React.useState('');
    const [model, setModel] = React.useState('');
    const [version, setVersion] = React.useState('');
    const [range, setRange] = React.useState<readonly [number, number] | null>(null);
    const [region, setRegion] = React.useState<ScatterRegion | null>(null);
    const [cat, setCat] = React.useState<CatFilter | null>(null);
    const [selectedId, setSelectedId] = React.useState<number | null>(null);
    const [bugNoticeDismissed, setBugNoticeDismissed] = React.useState(false);
    const [sort, setSort] = React.useState<{ key: SortKey; dir: 'asc' | 'desc' }>({ key: 'cost', dir: 'desc' });
    /** 高亮的分类（视觉层：点击分类数字 / 图例切换，**不**过滤数据） */
    const [highlight, setHighlight] = React.useState<HighlightTarget | null>(null);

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

    // 换档位 / 换房间：把筛选与选中清掉（原来的时间窗对新数据没意义）
    React.useEffect(() => {
        setProvider('');
        setModel('');
        setVersion('');
        setRange(null);
        setRegion(null);
        setCat(null);
        setSelectedId(null);
        setBugNoticeDismissed(false);
        setSort({ key: 'cost', dir: 'desc' });
        setHighlight(null);
    }, [scope, chatId]);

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
    const versionKeys = React.useMemo(() => new Set(rows.map((r) => versionKeyOf(r.appVersion))), [rows]);
    React.useEffect(() => {
        if (version !== '' && !versionKeys.has(version)) setVersion('');
    }, [versionKeys, version]);

    const base = React.useMemo(
        () => filterRows(rows, { provider, model, version, range: null }),
        [rows, provider, model, version],
    );
    const inRange = React.useMemo(
        () => filterRows(rows, { provider, model, version, range }),
        [rows, provider, model, version, range],
    );
    // 版本维度表：看当前供应商/模型/时间窗下的全部版本（不受版本过滤本身影响，行还都在）
    const versionRows = React.useMemo(() => filterRows(rows, { provider, model, range }), [rows, provider, model, range]);
    // 版本维度：无供应商/模型/时间窗筛选时直接用服务端口径的 `data.byVersion`（同一份契约）；
    // 有筛选时本地按过滤后的行重算（版本过滤本身不影响这张表，所以不看 version）
    const versions = React.useMemo(() => {
        const local = aggregateByVersion(versionRows, currentVersion === undefined ? {} : { currentVersion });
        if (
            provider === '' &&
            model === '' &&
            range === null &&
            data?.byVersion !== undefined &&
            data.byVersion.length > 0
        ) {
            return data.byVersion;
        }
        return local;
    }, [provider, model, range, data, versionRows, currentVersion]);
    /** 压缩记录：按段（段尾有压缩的段），全局按压缩时刻最近在前（scope=all 多房间也按时间排） */
    const compactionSegments = React.useMemo(
        () =>
            (data?.byContext ?? [])
                .filter((seg) => seg.compaction !== null)
                .sort((a, b) => (b.compaction?.at ?? 0) - (a.compaction?.at ?? 0)),
        [data],
    );
    const gapStats = React.useMemo(() => aggregateByGap(inRange).filter((s) => s.n > 0), [inRange]);
    const tableRows = React.useMemo(() => selectRows(inRange, { cat, region }), [inRange, cat, region]);
    const tableSorted = React.useMemo(() => {
        const mul = sort.dir === 'asc' ? 1 : -1;
        return tableRows
            .slice()
            .sort((a, b) => {
                const av = sortValue(a, sort.key);
                const bv = sortValue(b, sort.key);
                const cmp = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv), 'zh');
                return cmp !== 0 ? cmp * mul : a.id - b.id;
            })
            .slice(0, 80);
    }, [tableRows, sort]);
    const toggleSort = (key: SortKey): void => {
        setSort((cur) => {
            if (cur.key === key) return { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' };
            // 数值列默认从大到小（先看贵的/多的）；文本列从 A→Z
            return { key, dir: SORT_TEXT_KEYS.has(key) ? 'asc' : 'desc' };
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
    const kpis = React.useMemo(
        () => kpisOf(inRange, currentVersion === undefined ? {} : { currentVersion }),
        [inRange, currentVersion],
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

    const clearSelection = (): void => {
        setRegion(null);
        setCat(null);
    };

    return (
        <div className={cn('flex h-full min-h-0 w-full min-w-0 flex-1 flex-col bg-background text-foreground', className)} data-testid="cost-monitor">
            {/* 标题 + 两档切换 */}
            <header className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
                <h2 className="text-sm font-medium">花费分析</h2>
                <Tabs
                    value={scope}
                    onValueChange={(value) =>
                        setScope(value === 'all' ? 'all' : value === 'global' ? 'global' : 'chat')
                    }
                >
                    <TabsList>
                        <TabsTrigger value="chat">当前会话</TabsTrigger>
                        <TabsTrigger value="all">全部会话</TabsTrigger>
                        <TabsTrigger value="global">全局助手</TabsTrigger>
                    </TabsList>
                </Tabs>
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
                                这是 diy2 的 bug，不是你的用法问题：请先更新到最新版本再试；仍有就把报告发给开发者。
                                {historyBugRows.length > 0 ?
                                    `（已按当前版本 ${currentVersion ?? ''} 收敛，旧版本的 ${num(historyBugRows.length)} 次不再提示）` : null}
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

                {/* 过滤器 */}
                <div className="flex flex-wrap items-center gap-2 text-xs">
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
                    {version !== '' ? (
                        <Chip
                            text={`版本：${version === '__none' ? '未记录' : version}`}
                            onClear={() => {
                                setVersion('');
                                setSelectedId(null);
                            }}
                        />
                    ) : null}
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

                {/* KPI（按新能力分类：已知换段按语义拆开、bug 只认当前版本） */}
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
                    <KpiCard label="当前时间段" value={range === null ? '全段' : '已圈选'} note={rangeLabel(range)} />
                    <KpiCard label="时段内花费" value={money(kpis.cost)} note={`${num(kpis.n)} 次请求`} />
                    <KpiCard
                        label="多付（未命中部分）"
                        value={money(kpis.wasted)}
                        note={`占 ${pct(kpis.cost > 0 ? kpis.wasted / kpis.cost : 0)} · 未命中 ${num(kpis.missCount)} 次`}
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

                {/* 版本维度（按请求当时的 app 版本聚合；2026-12-19 用户） */}
                <section className="rounded-lg border border-border bg-card p-2.5" data-testid="cost-by-version">
                    <div className="mb-1 flex flex-wrap items-baseline gap-2">
                        <h3 className="text-xs font-medium">版本维度 · 按 app 版本聚合</h3>
                        <span className="text-xs text-muted-foreground">
                            按各请求当时的 app 版本（agent_turn_requests.app_version）分组 · 点版本行→按版本过滤
                        </span>
                    </div>
                    {versions.length === 0 ? (
                        <div className="py-4 text-center text-xs text-muted-foreground">还没有带金额的请求</div>
                    ) : (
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
                                    {versions.map((v) => {
                                        const key = v.version ?? '__none';
                                        const isCurrent = v.version !== null && v.version === currentVersion;
                                        const isActive = version === key;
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
                                                    setVersion(version === key ? '' : key);
                                                    setRange(null);
                                                    clearSelection();
                                                    setSelectedId(null);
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
                    )}
                </section>

                {/* 压缩记录（agent_context_compactions）：一眼看清每次压缩谁触发、压了多少、摘要花了多少 */}
                <section className="rounded-lg border border-border bg-card p-2.5" data-testid="cost-compactions">
                    <div className="mb-1 flex flex-wrap items-baseline gap-2">
                        <h3 className="text-xs font-medium">压缩记录 · 按上下文段</h3>
                        <span className="text-xs text-muted-foreground">
                            每次压缩 = 关一个上下文段（agent_context_compactions）· 段花费 = 该段内请求之和
                        </span>
                    </div>
                    {compactionSegments.length === 0 ? (
                        <div className="py-4 text-center text-xs text-muted-foreground">还没有压缩记录</div>
                    ) : (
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
                                    {compactionSegments.map((seg) => {
                                        const c = seg.compaction!;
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
                    )}
                </section>

                {/* 冷却时间（两次请求的间隔）视角：看间隔越长是否命中率越低（服务商缓存过期） */}
                <section className="rounded-lg border border-border bg-card p-2.5" data-testid="cost-by-gap">
                    <div className="mb-1 flex flex-wrap items-baseline gap-2">
                        <h3 className="text-xs font-medium">冷却时间 · 两次请求的间隔</h3>
                        <span className="text-xs text-muted-foreground">
                            同一 bot 上一条到这一条的间隔 · 看间隔越长是否命中率越低（服务商缓存过期）/ 多付多少
                        </span>
                    </div>
                    {gapStats.length === 0 ? (
                        <div className="py-4 text-center text-xs text-muted-foreground">当前筛选下没有请求</div>
                    ) : (
                        <div className="overflow-x-auto">
                            <table className="w-full text-xs">
                                <thead className="text-muted-foreground">
                                    <tr className="border-b border-border">
                                        <th className="px-1 py-1 text-left">间隔档位</th>
                                        <th className="px-1 py-1 text-right">请求数</th>
                                        <th className="px-1 py-1 text-right">命中率</th>
                                        <th className="px-1 py-1 text-right">花费</th>
                                        <th className="px-1 py-1 text-right">多付</th>
                                        <th className="px-1 py-1 text-right">已知换段</th>
                                        <th className="px-1 py-1 text-right">服务商侧</th>
                                        <th className="px-1 py-1 text-right">我们破坏缓存</th>
                                        <th className="px-1 py-1 text-right">平均间隔</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {gapStats.map((s) => (
                                        <tr
                                            key={s.bucket}
                                            data-testid={`cost-gap-${s.bucket}`}
                                            className="border-b border-border/50"
                                        >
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
                                                    onClick={() =>
                                                        toggleHighlight({ field: 'attr', value: 'known-reset' })
                                                    }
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
                                            <td
                                                className={cn(
                                                    'px-1 py-1 text-right tabular-nums',
                                                    s.selfN > 0 && 'text-destructive',
                                                )}
                                            >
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
                    )}
                </section>

                {/* ① 时序 */}
                <section className="rounded-lg border border-border bg-card p-2.5">
                    <div className="mb-1 flex flex-wrap items-baseline gap-2">
                        <h3 className="text-xs font-medium">① 时序 · 每个请求的花费</h3>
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
                            rows={base}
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
                        <FlowChart rows={inRange} cat={cat} onCatChange={setCat} highlight={highlight} />
                    </section>
                    <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                        <div className="mb-1">
                            <h3 className="text-xs font-medium">②c 花费构成</h3>
                            <p className="text-xs text-muted-foreground">
                                按归因的金额（当前时间段）· 点柱→过滤下表
                            </p>
                        </div>
                        <CompositionChart
                            rows={inRange}
                            cat={cat}
                            onCatChange={setCat}
                            highlight={highlight}
                            onHighlight={(cls) => toggleHighlight({ field: 'class', value: cls })}
                        />
                    </section>
                </div>

                {/* ③ 数据细节 */}
                <div className="grid gap-3 lg:grid-cols-2">
                    <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                        <div className="mb-1 flex flex-wrap items-center gap-2">
                            <h3 className="text-xs font-medium">③ 关键请求</h3>
                            <span className="text-xs text-muted-foreground">
                                {num(tableRows.length)} 条 · 点列头排序（默认花费降序）· 最多 80 行 · 点行看详情
                            </span>
                        </div>
                        <div className="max-h-72 overflow-auto">
                            {tableSorted.length === 0 ? (
                                <div className="py-8 text-center text-xs text-muted-foreground">
                                    当前范围 / 过滤下没有请求
                                </div>
                            ) : (
                                <table className="w-full text-xs">
                                    <thead className="sticky top-0 bg-card text-muted-foreground">
                                        <tr className="border-b border-border">
                                            {SORT_COLUMNS.map((col) => {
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
                                                            onClick={() => toggleSort(col.key)}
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
                                        {tableSorted.map((r) => (
                                            <tr
                                                key={r.id}
                                                className={cn(
                                                    'cursor-pointer border-b border-border/50 hover:bg-accent/50',
                                                    selectedId === r.id && 'bg-accent',
                                                )}
                                                onClick={() => setSelectedId(r.id)}
                                            >
                                                <td className="px-1 py-1 tabular-nums">{timeStr(r.at)}</td>
                                                <td className="max-w-32 truncate px-1 py-1">{r.chatName}</td>
                                                <td className="px-1 py-1">{r.provider}</td>
                                                <td className="px-1 py-1 font-mono">{r.appVersion ?? '未记录'}</td>
                                                <td className="px-1 py-1 text-right tabular-nums">{r.step}</td>
                                                <td className="px-1 py-1 text-right tabular-nums">{num(r.inputTokens)}</td>
                                                <td className="px-1 py-1 text-right tabular-nums">{pct(r.hitRatio)}</td>
                                                <td className="px-1 py-1 text-right font-medium tabular-nums">
                                                    {money(r.cost)}
                                                </td>
                                                <td className="px-1 py-1">
                                                    <AttrPill attr={r.attr} resetKind={r.resetKind} />
                                                    {r.diffText !== '' ? (
                                                        <span className="ml-1 text-muted-foreground">{r.diffText}</span>
                                                    ) : null}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            )}
                        </div>
                    </section>
                    <section className="min-w-0 rounded-lg border border-border bg-card p-2.5">
                        <h3 className="mb-1 text-xs font-medium">请求数据行</h3>
                        {selected === null ? (
                            <p className="py-8 text-center text-xs text-muted-foreground">
                                点时序图 / 散点图里的点，或点左表任意一行 → 这里显示请求的数据行
                            </p>
                        ) : (
                            <RequestDetail row={selected} rows={rows} selectedId={selectedId} onSelect={setSelectedId} />
                        )}
                    </section>
                </div>

            </div>
        </div>
    );
}

function _attrVarOf(attr: string): string {
    return (ATTR_VAR as Record<string, string>)[attr] ?? '--muted-foreground';
}

/** KPI「已知换段（合法）」的 note：按语义拆分（只列 >0 的；没有就「无换段」） */
function kpiResetNote(byKind: Readonly<Record<string, number>>): string {
    const parts = RESET_KIND_ORDER.filter((k) => (byKind[k] ?? 0) > 0).map(
        (k) => `${RESET_KIND_LABEL[k]} ${String(byKind[k])}`,
    );
    return parts.length === 0 ? '无换段' : parts.join(' · ');
}

/** 「复制 bug 报告」的正文：开发拿去定位用的最小信息集（chatId + 请求 id / turnId + 模型 + 时间） */
function bugReportText(
    rows: readonly CostRow[],
    chatId: string,
    scope: Scope,
    currentVersion?: string,
    currentCommit?: string,
): string {
    const sample = [...rows].sort((a, b) => b.cost - a.cost).slice(0, 20);
    const wasted = rows.reduce((a, r) => a + (r.wasted ?? 0), 0);
    const models = [...new Set(sample.map((r) => r.modelKey ?? '—'))].join(', ');
    return [
        '【diy2 花费分析 · bug 报告】',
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

function KpiCard({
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
    /** 给了就变成可点击（点击分类数字 → 图上高亮该分类） */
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

function AttrPill({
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

function RequestDetail({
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
                    v={`${fullTime(row.at)} · ${durationMsWords(row.durationMs)} · ${row.status}`}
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

function DetailKv({ k, v, mono = false }: { k: string; v: string; mono?: boolean }): React.ReactNode {
    return (
        <div className="flex gap-2">
            <dt className="w-20 shrink-0 text-muted-foreground">{k}</dt>
            <dd className={cn('min-w-0 break-all', mono && 'font-mono')}>{v}</dd>
        </div>
    );
}
