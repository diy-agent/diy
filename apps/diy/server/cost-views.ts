// cost-views.ts —— 花费分析的**服务端视图**（#272 性能优化：前端不再持有 7.6 万行）。
//
// 为什么在服务端做：
//   · /api/cost/analysis 全量逐请求（59MB 未压缩）只适合小数据；天数一放大就疼。
//   · 这里基于 readCostAnalysis 的内存缓存（全量请求行）做**过滤 / 聚合 / 分页 / 降采样**，
//     页面只要几百~几千个图点 + 当前页 50 行请求明细。
//
// 三个口：
//   · buildCostOverview —— 图表视图要的一切：KPI / 版本表 / 压缩记录 / 时序点 / 散点 /
//     流向 / 构成 / 冷却（分箱 + 归因 + 档位表）。过滤条件全在服务端套（口径与 UI derive 同源）。
//   · buildCostRequestsPage —— 逐请求明细的**服务端过滤 + 排序 + 分页**，列式紧凑传输（去重复 key）。
//   · buildCostRequestDetail —— 单条请求 + 同一轮各 step（选中详情用）。
//
// 过滤口径（2026-12-31 用户 / 原 CostMonitorPanel 逻辑逐条搬过来，别改语义）：
//   · base     = scope 行 → provider / model / 生效版本过滤（不含时间窗）
//   · inRange  = base + 时间窗 [from, to]（按请求完成时刻 at）
//   · catRows  = inRange + 点柱筛选 cat（不含散点框选）—— KPI / 冷却表 / 冷却图 / 明细表 / 冷却档位都用它
//   · chartRows= catRows + 散点框选 region —— 流向 / 构成 / 冷却多付归因都用它
//   · timeRows = base + cat（不含时间窗、不含 region）—— 全局时序图（保留完整时间轴供圈选）

import {
    aggregateByClass,
    aggregateByGap,
    aggregateByVersion,
    aggregateByWaste,
    aggregateFlowByClass,
    defaultCacheTtlMsOf,
    downsampleForPlot,
    encodeCompact,
    enrichRows,
    filterRows,
    gapBins,
    gapCausesOf,
    kpisOf,
    plainRequest,
    selectRows,
    sortCostRows,
    trendBucketsOf,
    versionKeyOf,
    POINT_COLUMNS,
    REQUEST_COLUMNS,
    type CompactBlock,
    type CostOverviewData,
    type CostRequestDetailData,
    type CostRequestSortKey,
    type CostRequestsPage,
    type CostRow,
    type GapBucketStat,
    type ScatterRegion,
} from '@diy-agent/cost-monitor/derive';
import type { CostAnalysisData, CostContextSegment } from '@diy-agent/cost-monitor';

type SegWithCompaction = CostContextSegment & { readonly compaction: NonNullable<CostContextSegment['compaction']> };

export interface CostViewParams {
    readonly provider?: string;
    readonly model?: string;
    /** 原始版本参数：'' / '__all' = 全部；'__current' = 当前版本（无数据则回落全部）；其余 = 具体版本 key */
    readonly version?: string;
    readonly from?: number;
    readonly to?: number;
    readonly cat?: { readonly field: 'attr' | 'provider' | 'class'; readonly value: string } | null;
    readonly region?: ScatterRegion | null;
}

export interface CostSortSpec {
    readonly key: CostRequestSortKey;
    readonly dir: 'asc' | 'desc';
}

/** overview 构建选项（#272 u8）：TTL 阈值注入——worker 端用动态估计 / 兜底下界，缺省走 derive 缺省表 */
export interface CostViewOptions {
    readonly ttlMsOf?: (provider: string) => number;
}

interface FilteredCtx {
    readonly rows: readonly CostRow[];
    readonly effectiveVersion: string;
    readonly range: readonly [number, number] | null;
    readonly base: readonly CostRow[];
    readonly inRange: readonly CostRow[];
    readonly catRows: readonly CostRow[];
    readonly chartRows: readonly CostRow[];
    readonly timeRows: readonly CostRow[];
}

function resolveVersion(
    rows: readonly CostRow[],
    currentVersion: string | undefined,
    raw: string | undefined,
): string {
    if (raw === undefined || raw === '' || raw === '__all') return '';
    if (raw === '__current') {
        if (currentVersion === undefined || currentVersion === '') return '';
        return rows.some((r) => versionKeyOf(r.appVersion) === currentVersion) ? currentVersion : '';
    }
    return raw;
}

function filteredContext(data: CostAnalysisData, params: CostViewParams): FilteredCtx {
    const rows = enrichRows(data);
    const provider = params.provider ?? '';
    const model = params.model ?? '';
    const effectiveVersion = resolveVersion(rows, data.currentVersion, params.version);
    const range: readonly [number, number] | null =
        params.from !== undefined && params.to !== undefined && Number.isFinite(params.from) && Number.isFinite(params.to)
            ? [params.from, params.to]
            : null;
    const f = { provider, model, version: effectiveVersion };
    const base = filterRows(rows, { ...f, range: null });
    const inRange = filterRows(rows, { ...f, range });
    const cat = params.cat ?? null;
    const region = params.region ?? null;
    const catRows = selectRows(inRange, { cat, region: null });
    const chartRows = selectRows(inRange, { cat, region });
    const timeRows = selectRows(base, { cat, region: null });
    return { rows, effectiveVersion, range, base, inRange, catRows, chartRows, timeRows };
}

/** 压缩记录（与 UI 原逻辑同口径：时段看压缩时刻，供应商/模型/版本看「紧接压缩后第一条请求」） */
function compactionsOf(
    data: CostAnalysisData,
    allRows: readonly CostRow[],
    params: CostViewParams,
    effectiveVersion: string,
    range: readonly [number, number] | null,
): SegWithCompaction[] {
    const all = (data.byContext ?? []).filter((s): s is SegWithCompaction => s.compaction !== null);
    const provider = params.provider ?? '';
    const model = params.model ?? '';
    const hasAttr = provider !== '' || model !== '' || effectiveVersion !== '';
    let out: readonly SegWithCompaction[] = all;
    if (range !== null) {
        out = out.filter((s) => s.compaction.at >= range[0] && s.compaction.at <= range[1]);
    }
    if (hasAttr) {
        const byBot = new Map<string, CostRow[]>();
        for (const r of allRows) {
            const key = `${r.chatId}\u0000${r.botId ?? ''}`;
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
}

function encodePoints(rows: readonly CostRow[]): CompactBlock {
    return encodeCompact(rows as unknown as Array<Record<string, unknown>>, POINT_COLUMNS);
}

/** 图表视图的总览（服务端过滤 + 服务端聚合 + 降采样；只回几百~几千个点） */
export function buildCostOverview(
    data: CostAnalysisData,
    params: CostViewParams,
    opts: CostViewOptions = {},
): CostOverviewData {
    const ttlMsOf = opts.ttlMsOf ?? defaultCacheTtlMsOf;
    const ctx = filteredContext(data, params);
    const { rows, effectiveVersion, range, base, inRange, catRows, chartRows, timeRows } = ctx;
    const currentVersion = data.currentVersion;
    const provider = params.provider ?? '';
    const model = params.model ?? '';

    const providers = [...new Set(rows.map((r) => r.provider))].sort();
    const models = [
        ...new Set(
            rows
                .filter((r) => provider === '' || r.provider === provider)
                .map((r) => r.modelKey ?? ''),
        ),
    ]
        .filter((m) => m !== '')
        .sort();
    const versionKeys = [...new Set(rows.map((r) => versionKeyOf(r.appVersion)))];
    const versionStats =
        provider === '' && model === '' && range === null && (data.byVersion?.length ?? 0) > 0
            ? (data.byVersion ?? [])
            : aggregateByVersion(
                  filterRows(rows, { provider, model, range }),
                  currentVersion === undefined ? {} : { currentVersion },
              );

    const kpis = kpisOf(catRows, currentVersion === undefined ? {} : { currentVersion });
    const legendClasses = aggregateByClass(base).map((g) => g.cls);

    const bugRows = rows.filter(
        (r) => r.attr === 'self' && (currentVersion === undefined || r.appVersion === currentVersion),
    );
    const bugWasted = bugRows.reduce((a, r) => a + (r.wasted ?? 0), 0);
    const historyBugRows =
        currentVersion === undefined
            ? []
            : rows.filter((r) => r.attr === 'self' && r.appVersion !== currentVersion);
    const bugSample = bugRows
        .slice()
        .sort((a, b) => b.cost - a.cost)
        .slice(0, 20)
        .map(plainRequest);

    const timeBounds: readonly [number, number] | null =
        timeRows.length > 0 ? [timeRows[0]!.at, timeRows[timeRows.length - 1]!.at] : null;

    const typedGap = catRows.filter((r) => r.gapMin !== null && r.gapMin > 0);
    const attrCounts: Record<string, number> = {};
    for (const r of typedGap) attrCounts[r.attr] = (attrCounts[r.attr] ?? 0) + 1;

    return {
        generatedAt: data.generatedAt,
        scope: data.scope,
        chatId: data.chatId,
        chats: data.chats,
        ...(currentVersion === undefined ? {} : { currentVersion }),
        ...(data.currentCommit === undefined ? {} : { currentCommit: data.currentCommit }),
        allCount: rows.length,
        filteredCount: catRows.length,
        providers,
        models,
        versionKeys,
        effectiveVersion,
        versionStats,
        kpis,
        legendClasses,
        bug: {
            count: bugRows.length,
            wasted: bugWasted,
            historyCount: historyBugRows.length,
            sample: bugSample,
        },
        timeBounds,
        timePoints: encodePoints(downsampleForPlot(timeRows, 1800)),
        scatterPoints: encodePoints(downsampleForPlot(inRange, 1200)),
        flow: aggregateFlowByClass(chartRows),
        composition: aggregateByClass(chartRows),
        gap: {
            points: encodePoints(downsampleForPlot(typedGap, 1500)),
            bins: gapBins(typedGap),
            stats: aggregateByGap(catRows).filter((s) => s.n > 0) as GapBucketStat[],
            causes: gapCausesOf(catRows),
            attrCounts,
            sameTurnCount: catRows.filter((r) => r.sameTurn).length,
            noGap: catRows.filter((r) => r.gapMin === null).length,
        },
        compactions: compactionsOf(data, rows, params, effectiveVersion, range),
        // #272 u8：未命中口径拆分（当前筛选 = catRows）+ 时间序列（全局时间轴 = timeRows，时间窗不裁剪）
        waste: aggregateByWaste(catRows, ttlMsOf),
        trend: {
            daily: trendBucketsOf(timeRows, 'day', ttlMsOf),
            hourly: trendBucketsOf(timeRows, 'hour', ttlMsOf),
        },
    };
}

/** 逐请求明细：服务端过滤 + 排序 + 分页（列式紧凑块） */
export function buildCostRequestsPage(
    data: CostAnalysisData,
    params: CostViewParams,
    sort: CostSortSpec,
    pageRaw: number,
    pageSizeRaw: number,
): CostRequestsPage {
    const ctx = filteredContext(data, params);
    const pageSize = Math.max(1, Math.min(Math.round(Number.isFinite(pageSizeRaw) ? pageSizeRaw : 50), 500));
    const sorted = sortCostRows(ctx.catRows, sort.key, sort.dir);
    const total = sorted.length;
    const pageCount = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.max(0, Math.min(Number.isFinite(pageRaw) ? Math.round(pageRaw) : 0, pageCount - 1));
    const slice = sorted.slice(page * pageSize, (page + 1) * pageSize).map(plainRequest);
    return {
        total,
        page,
        pageSize,
        pageCount,
        block: encodeCompact(slice as unknown as Array<Record<string, unknown>>, REQUEST_COLUMNS),
    };
}

/** 单条请求 + 同一轮各 step（选中详情） */
export function buildCostRequestDetail(data: CostAnalysisData, id: number): CostRequestDetailData | null {
    const rows = enrichRows(data);
    const row = rows.find((r) => r.id === id);
    if (row === undefined) return null;
    const turnRows = rows
        .filter((r) => r.chatId === row.chatId && r.turn === row.turn)
        .sort((a, b) => a.step - b.step || a.id - b.id)
        .map(plainRequest);
    return { row: plainRequest(row), turnRows };
}

/** URL 查询参数 → CostViewParams（app.ts 路由解析用；和客户端 query 拼写同一份） */
export function parseCostViewParams(get: (key: string) => string | null): CostViewParams {
    const str = (key: string): string | undefined => {
        const v = get(key);
        return v === null || v === '' ? undefined : v;
    };
    const num = (key: string): number | undefined => {
        const v = get(key);
        if (v === null || v === '') return undefined;
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
    };
    const catField = get('catField');
    const catValue = get('catValue');
    const cat: { readonly field: 'attr' | 'provider' | 'class'; readonly value: string } | null =
        (catField === 'attr' || catField === 'provider' || catField === 'class') &&
        catValue !== null &&
        catValue !== ''
            ? { field: catField, value: catValue }
            : null;
    const x0 = num('regionX0');
    const x1 = num('regionX1');
    const y0 = num('regionY0');
    const y1 = num('regionY1');
    const region = x0 !== undefined && x1 !== undefined && y0 !== undefined && y1 !== undefined ? { x0, x1, y0, y1 } : null;
    const provider = str('provider');
    const model = str('model');
    const version = str('version');
    const from = num('from');
    const to = num('to');
    return {
        ...(provider === undefined ? {} : { provider }),
        ...(model === undefined ? {} : { model }),
        ...(version === undefined ? {} : { version }),
        ...(from === undefined ? {} : { from }),
        ...(to === undefined ? {} : { to }),
        ...(cat === null ? {} : { cat }),
        ...(region === null ? {} : { region }),
    };
}
