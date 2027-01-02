// derive.ts —— 花费分析的纯函数：行补全 / 过滤 / 聚合 / 格式化。
//
// 这些口径写进纯函数是为了可单测，也为了「图表 / 表 / 详情」读的是同一份判断。
// 全部口径（与服务端 cost-analysis.ts 一套）见 `docs/cost-analysis.md`（#272 走查后写定）。

import type { CostAnalysisData, CostAttr, CostContextSegment, CostRequest, CostVersionStat } from './types';

export type HitKind = 'hit' | 'partial' | 'miss';

/** 一个请求 + 派生展示字段 */
export interface CostRow extends CostRequest {
    readonly date: Date;
    readonly hitKind: HitKind;
    readonly chatName: string;
    readonly modelShort: string;
    /** 新能力分类（fine-grained）：归因细分（已知换段按语义拆开） */
    readonly cls: CostClass;
    /** attr === 'known-reset' 时的换段语义裸类名 */
    readonly resetKind?: ResetKind;
}

// ---------- 新能力分类：归因细分（已知换段按语义拆开） ----------

export type ResetKind =
    | 'compact'
    | 'uncontrolled-change'
    | 'help-changed'
    | 'strategy-changed'
    | 'model-changed'
    | 'reset'
    | 'other';

export const RESET_KIND_ORDER: readonly ResetKind[] = [
    'compact',
    'uncontrolled-change',
    'help-changed',
    'strategy-changed',
    'model-changed',
    'reset',
    'other',
];

export const RESET_KIND_LABEL: Record<ResetKind, string> = {
    compact: '压缩换段',
    'uncontrolled-change': '不可控前缀变更',
    'help-changed': 'help 段变',
    'strategy-changed': '策略切换',
    'model-changed': '换模型',
    reset: '清零',
    other: '其他换段',
};

/** 换段语义（先看新增的 knownResetKind；旧数据从 knownReset 文本头里拆） */
export function resetKindOf(row: Pick<CostRequest, 'knownResetKind' | 'knownReset'>): ResetKind {
    const raw = (row.knownResetKind ?? (row.knownReset ?? '').split(' · ')[0] ?? '').trim();
    if (
        raw === 'compact' ||
        raw === 'uncontrolled-change' ||
        raw === 'help-changed' ||
        raw === 'strategy-changed' ||
        raw === 'model-changed' ||
        raw === 'reset'
    ) {
        return raw;
    }
    return 'other';
}

export type CostClass = 'hit' | 'self' | 'provider' | 'unknown' | `known-reset:${ResetKind}`;

export function classOf(row: Pick<CostRequest, 'attr' | 'knownResetKind' | 'knownReset'>): CostClass {
    if (row.attr === 'known-reset') return `known-reset:${resetKindOf(row)}`;
    return row.attr;
}

export const CLASS_ORDER: readonly CostClass[] = [
    'hit',
    'known-reset:compact',
    'known-reset:uncontrolled-change',
    'known-reset:help-changed',
    'known-reset:strategy-changed',
    'known-reset:model-changed',
    'known-reset:reset',
    'known-reset:other',
    'self',
    'provider',
    'unknown',
];

export const CLASS_LABEL: Record<CostClass, string> = {
    hit: '正常命中',
    'known-reset:compact': '换段 · 压缩',
    'known-reset:uncontrolled-change': '换段 · 不可控前缀',
    'known-reset:help-changed': '换段 · help 变',
    'known-reset:strategy-changed': '换段 · 策略切换',
    'known-reset:model-changed': '换段 · 换模型',
    'known-reset:reset': '换段 · 清零',
    'known-reset:other': '换段 · 其它',
    self: '我们破坏缓存（bug）',
    provider: '服务商侧',
    unknown: '无 trace',
};

export const CLASS_VAR: Record<CostClass, string> = {
    hit: '--chart-2',
    'known-reset:compact': '--chart-3',
    'known-reset:uncontrolled-change': '--chart-4',
    'known-reset:help-changed': '--chart-5',
    'known-reset:strategy-changed': '--chart-1',
    'known-reset:model-changed': '--chart-3',
    'known-reset:reset': '--muted-foreground',
    'known-reset:other': '--chart-3',
    self: '--destructive',
    provider: '--warning',
    unknown: '--muted-foreground',
};

export interface ClassAggregate {
    readonly cls: CostClass;
    readonly cost: number;
    readonly wasted: number;
    readonly n: number;
}

export function aggregateByClass(rows: readonly CostRow[]): ClassAggregate[] {
    const acc = new Map<CostClass, { cls: CostClass; cost: number; wasted: number; n: number }>();
    for (const r of rows) {
        let g = acc.get(r.cls);
        if (g === undefined) {
            g = { cls: r.cls, cost: 0, wasted: 0, n: 0 };
            acc.set(r.cls, g);
        }
        g.cost += r.cost;
        g.wasted += r.wasted ?? 0;
        g.n += 1;
    }
    return CLASS_ORDER.flatMap((cls) => {
        const g = acc.get(cls);
        return g === undefined ? [] : [g];
    });
}

export const ATTR_ORDER: readonly CostAttr[] = ['hit', 'known-reset', 'self', 'provider', 'unknown'];

export const ATTR_LABEL: Record<CostAttr, string> = {
    hit: '正常命中',
    'known-reset': '已知换段（压缩/不可控变更）',
    self: '我们破坏缓存',
    provider: '服务商侧',
    unknown: '无 trace',
};

/**
 * 每类归因对应的 CSS 变量 —— 按**告警级别**取语义色（2026-12-18 用户）：
 *   hit = 正常（--chart-2 青）· self = 我们自己的 bug（--destructive 红）
 *   provider = 服务商侧（--warning 黄，warn 级）· known-reset = 已知换段（--chart-3 灰蓝）
 *   unknown = 无 trace（灰）
 */
export const ATTR_VAR: Record<CostAttr, string> = {
    hit: '--chart-2',
    'known-reset': '--chart-3',
    self: '--destructive',
    provider: '--warning',
    unknown: '--muted-foreground',
};

export const KIND_LABEL: Record<HitKind, string> = {
    hit: '缓存命中',
    partial: '部分命中',
    miss: '缓存未命中',
};

export const KIND_VAR: Record<HitKind, string> = {
    hit: '--chart-2',
    partial: '--warning',
    miss: '--destructive',
};

export function hitKindOf(hitRatio: number): HitKind {
    if (hitRatio >= 0.8) return 'hit';
    if (hitRatio >= 0.3) return 'partial';
    return 'miss';
}

export function enrichRow(r: CostRequest, nameById: ReadonlyMap<string, string>): CostRow {
    return {
        ...r,
        date: new Date(r.at),
        hitKind: hitKindOf(r.hitRatio),
        chatName: nameById.get(r.chatId) ?? r.chatId,
        modelShort: r.model.includes('/') ? (r.model.split('/').pop() ?? r.model) : r.model,
        cls: classOf(r),
        ...(r.attr === 'known-reset' ? { resetKind: resetKindOf(r) } : {}),
    };
}

export function enrichRows(data: CostAnalysisData | null): CostRow[] {
    if (data === null) return [];
    const nameById = new Map(data.chats.map((c) => [c.id, c.name]));
    return data.requests
        .map((r): CostRow => enrichRow(r, nameById))
        .sort((a, b) => a.at - b.at || a.id - b.id);
}

export interface RowFilters {
    provider: string;
    model: string;
    range: readonly [number, number] | null;
    /** 版本过滤：'' = 全部；'__none' = 未记录版本；其余 = app 版本串 */
    version?: string;
}

/** 版本过滤值：未记录版本归到 `__none`（与 UI 表行 key 同口径） */
export function versionKeyOf(version: string | undefined | null): string {
    return version === undefined || version === null || version === '' ? '__none' : version;
}

/** 供应商 / 模型 / 版本 / 时间窗过滤（三张剖面图与表格共用这一段） */
export function filterRows(rows: readonly CostRow[], f: RowFilters): CostRow[] {
    const version = f.version ?? '';
    return rows.filter(
        (r) =>
            (f.provider === '' || r.provider === f.provider) &&
            (f.model === '' || r.modelKey === f.model) &&
            (f.range === null || (r.at >= f.range[0] && r.at <= f.range[1])) &&
            (version === '' || versionKeyOf(r.appVersion) === version),
    );
}

/**
 * 版本维度聚合（按请求当时的 app 版本）：currentVersion 给了就排在首位；
 * 当前版本还没请求也占一行（0 次，方便看升级后的收敛）。
 */
export function aggregateByVersion(
    rows: readonly CostRow[],
    options: { currentVersion?: string } = {},
): CostVersionStat[] {
    const groups = new Map<
        string | null,
        {
            version: string | null;
            requests: number;
            cost: number;
            wasted: number;
            attrs: Record<CostAttr, number>;
            firstAt: number | null;
            lastAt: number | null;
        }
    >();
    const touch = (version: string | null) => {
        let g = groups.get(version);
        if (g === undefined) {
            g = {
                version,
                requests: 0,
                cost: 0,
                wasted: 0,
                attrs: { hit: 0, 'known-reset': 0, self: 0, provider: 0, unknown: 0 },
                firstAt: null,
                lastAt: null,
            };
            groups.set(version, g);
        }
        return g;
    };
    for (const r of rows) {
        const g = touch(r.appVersion === undefined || r.appVersion === '' ? null : r.appVersion);
        g.requests += 1;
        g.cost += r.cost;
        g.wasted += r.wasted ?? 0;
        g.attrs[r.attr] += 1;
        g.firstAt = g.firstAt === null ? r.at : Math.min(g.firstAt, r.at);
        g.lastAt = g.lastAt === null ? r.at : Math.max(g.lastAt, r.at);
    }
    if (options.currentVersion !== undefined && !groups.has(options.currentVersion)) touch(options.currentVersion);
    return [...groups.values()].sort((a, b) => {
        const ac = a.version === options.currentVersion ? 0 : 1;
        const bc = b.version === options.currentVersion ? 0 : 1;
        if (ac !== bc) return ac - bc;
        const an = a.version === null ? 1 : 0;
        const bn = b.version === null ? 1 : 0;
        if (an !== bn) return an - bn;
        return (b.lastAt ?? 0) - (a.lastAt ?? 0);
    });
}

// ---------- 冷却时间（两次请求的间隔）视角 ----------

export type GapBucket = 'same-turn' | 'under5' | 'under15' | 'under60' | 'over60' | 'unknown';

export const GAP_BUCKET_ORDER: readonly GapBucket[] = [
    'same-turn',
    'under5',
    'under15',
    'under60',
    'over60',
    'unknown',
];

export const GAP_BUCKET_LABEL: Record<GapBucket, string> = {
    'same-turn': '同轮内',
    under5: '< 5 分钟',
    under15: '5–15 分钟',
    under60: '15–60 分钟',
    over60: '≥ 1 小时',
    unknown: '首条（无上条）',
};

/** 按两次请求的间隔（gapMin）分档；同轮内单独一档，没有上条的归 unknown */
export function gapBucketOf(row: Pick<CostRow, 'gapMin' | 'sameTurn'>): GapBucket {
    if (row.sameTurn) return 'same-turn';
    if (row.gapMin === null) return 'unknown';
    if (row.gapMin < 5) return 'under5';
    if (row.gapMin < 15) return 'under15';
    if (row.gapMin < 60) return 'under60';
    return 'over60';
}

export interface GapBucketStat {
    readonly bucket: GapBucket;
    readonly n: number;
    /** 命中次数（hitKind === 'hit'） */
    readonly hitN: number;
    /** token 加权的缓存命中率 = sum(cacheRead) / sum(input)；input 为 0 时为 0 */
    readonly hitRate: number;
    readonly cost: number;
    readonly wasted: number;
    readonly providerN: number;
    readonly selfN: number;
    /** 已知换段（合法）次数：known-reset 细分总 ----------------------------------- */
    readonly knownResetN: number;
    /** 该档平均间隔（分钟；同轮/unknown 不算） */
    readonly avgGapMin: number | null;
}

/**
 * 图表降采样（2026-12-31）：把占绝大多数的 hitKind==='hit' 行等距采样到 ≤ maxHit；
 * 非命中（miss/unknown）全保留（那才是要看的）；keep 指定的行（选中/高亮）强制保留。
 * 只用于**画图**（统计/KPI/表格仍用全量）。
 */
export function sampleRowsForPlot(
    rows: readonly CostRow[],
    opts: { maxHit?: number; keep?: (r: CostRow) => boolean } = {},
): readonly CostRow[] {
    const maxHit = opts.maxHit ?? 3000;
    let hitCount = 0;
    for (const r of rows) if (r.hitKind === 'hit') hitCount += 1;
    if (hitCount <= maxHit) return rows;
    const step = Math.ceil(hitCount / maxHit);
    let i = 0;
    const out: CostRow[] = [];
    for (const r of rows) {
        if (r.hitKind !== 'hit' || opts.keep?.(r) === true) {
            out.push(r);
            continue;
        }
        if (i % step === 0) out.push(r);
        i += 1;
    }
    return out;
}

/**
 * 冷却时间视角：按间隔分档聚合（固定输出全部六档，顺序同 GAP_BUCKET_ORDER）。
 * 用来回答「隔多久没请求才容易缓存过期（服务商侧 miss）/ 多付多少」。
 */
export function aggregateByGap(rows: readonly CostRow[]): GapBucketStat[] {
    const acc = new Map<
        GapBucket,
        {
            n: number;
            hitN: number;
            input: number;
            cacheRead: number;
            cost: number;
            wasted: number;
            providerN: number;
            selfN: number;
            knownResetN: number;
            gapSum: number;
            gapN: number;
        }
    >();
    for (const b of GAP_BUCKET_ORDER) {
        acc.set(b, {
            n: 0,
            hitN: 0,
            input: 0,
            cacheRead: 0,
            cost: 0,
            wasted: 0,
            providerN: 0,
            selfN: 0,
            knownResetN: 0,
            gapSum: 0,
            gapN: 0,
        });
    }
    for (const r of rows) {
        const g = acc.get(gapBucketOf(r))!;
        g.n += 1;
        if (r.hitKind === 'hit') g.hitN += 1;
        g.input += r.inputTokens;
        g.cacheRead += r.cacheReadTokens;
        g.cost += r.cost;
        g.wasted += r.wasted ?? 0;
        if (r.attr === 'provider') g.providerN += 1;
        if (r.attr === 'self') g.selfN += 1;
        if (r.attr === 'known-reset') g.knownResetN += 1;
        if (r.gapMin !== null && !r.sameTurn) {
            g.gapSum += r.gapMin;
            g.gapN += 1;
        }
    }
    return GAP_BUCKET_ORDER.map((bucket) => {
        const g = acc.get(bucket)!;
        return {
            bucket,
            n: g.n,
            hitN: g.hitN,
            hitRate: g.input > 0 ? g.cacheRead / g.input : 0,
            cost: g.cost,
            wasted: g.wasted,
            providerN: g.providerN,
            selfN: g.selfN,
            knownResetN: g.knownResetN,
            avgGapMin: g.gapN > 0 ? g.gapSum / g.gapN : null,
        };
    });
}

// ---------- 高亮（分类数字可点击 → 图上高亮该分类，不清除其他数据） ----------

/** 高亮目标：归因（attr，如 provider / known-reset / self）或归因细分（class） */
export interface HighlightTarget {
    readonly field: 'attr' | 'class';
    readonly value: string;
}

/** 某一行是否命中高亮目标（无高亮时全部命中） */
export function isHighlighted(row: Pick<CostRow, 'attr' | 'cls'>, highlight: HighlightTarget | null): boolean {
    if (highlight === null) return true;
    return highlight.field === 'attr' ? row.attr === highlight.value : row.cls === highlight.value;
}

/** 某归因细分（class）是否命中高亮目标（attr='known-reset' 命中六类换段） */
export function classHighlighted(cls: CostClass, highlight: HighlightTarget | null): boolean {
    if (highlight === null) return true;
    if (highlight.field === 'class') return cls === highlight.value;
    if (highlight.value === 'known-reset') return cls.startsWith('known-reset:');
    return cls === highlight.value;
}

/**
 * 图上不透明度：高亮时命中项用 base、其余淡化到 base 的 15%（**仍画出来**，不清除数据）。
 */
export function highlightAlpha(matched: boolean, highlight: HighlightTarget | null, base: number): number {
    if (highlight === null) return base;
    return matched ? base : Math.round(base * 0.15 * 100) / 100;
}

export interface ScatterRegion {
    /** 命中率区间 [0,1] */
    readonly x0: number;
    readonly x1: number;
    /** 花费区间（USD，线性） */
    readonly y0: number;
    readonly y1: number;
}

export interface RowSelectors {
    /** 点柱过滤：归因 / 供应商 / 归因细分（class） */
    readonly cat: { readonly field: 'attr' | 'provider' | 'class'; readonly value: string } | null;
    /** 散点框选区域 */
    readonly region: ScatterRegion | null;
}

/** 表格 / 详情用的行（在时间窗过滤之后再套点选条件） */
export function selectRows(rows: readonly CostRow[], sel: RowSelectors): CostRow[] {
    return rows.filter((r) => {
        if (sel.cat !== null) {
            const v = sel.cat.field === 'attr' ? r.attr : sel.cat.field === 'class' ? r.cls : r.provider;
            if (v !== sel.cat.value) return false;
        }
        if (sel.region !== null) {
            const g = sel.region;
            if (r.hitRatio < g.x0 || r.hitRatio > g.x1 || r.cost < g.y0 || r.cost > g.y1) return false;
        }
        return true;
    });
}

export interface AttrAggregate {
    readonly attr: CostAttr;
    readonly cost: number;
    readonly wasted: number;
    readonly n: number;
}

export function aggregateByAttr(rows: readonly CostRow[]): AttrAggregate[] {
    return ATTR_ORDER.map((attr) => {
        const rs = rows.filter((r) => r.attr === attr);
        return {
            attr,
            cost: rs.reduce((a, r) => a + r.cost, 0),
            wasted: rs.reduce((a, r) => a + (r.wasted ?? 0), 0),
            n: rs.length,
        };
    }).filter((g) => g.n > 0);
}

export interface FlowLink {
    readonly provider: string;
    readonly attr: CostAttr;
    readonly cost: number;
    readonly wasted: number;
    readonly n: number;
}

export interface FlowAggregate {
    readonly providers: ReadonlyArray<{ readonly name: string; readonly cost: number }>;
    readonly attrs: ReadonlyArray<{ readonly attr: CostAttr; readonly cost: number }>;
    readonly links: readonly FlowLink[];
}

/** 供应商 → 归因的流向聚合（两条轴各自按总花费降序；缺项不补 0） */
export function aggregateFlow(rows: readonly CostRow[]): FlowAggregate {
    const linkMap = new Map<string, { provider: string; attr: CostAttr; cost: number; wasted: number; n: number }>();
    for (const r of rows) {
        const key = `${r.provider}\u0000${r.attr}`;
        const cur = linkMap.get(key);
        if (cur === undefined) {
            linkMap.set(key, { provider: r.provider, attr: r.attr, cost: r.cost, wasted: r.wasted ?? 0, n: 1 });
        } else {
            cur.cost += r.cost;
            cur.wasted += r.wasted ?? 0;
            cur.n += 1;
        }
    }
    const links = [...linkMap.values()];
    const prov = new Map<string, number>();
    const attr = new Map<CostAttr, number>();
    for (const l of links) {
        prov.set(l.provider, (prov.get(l.provider) ?? 0) + l.cost);
        attr.set(l.attr, (attr.get(l.attr) ?? 0) + l.cost);
    }
    return {
        providers: [...prov.entries()].map(([name, cost]) => ({ name, cost })).sort((a, b) => b.cost - a.cost),
        attrs: ATTR_ORDER.filter((a) => attr.has(a)).map((a) => ({ attr: a, cost: attr.get(a) ?? 0 })),
        links,
    };
}

export interface ClassFlowLink {
    readonly provider: string;
    readonly cls: CostClass;
    readonly cost: number;
    readonly wasted: number;
    readonly n: number;
}

export interface ClassFlowAggregate {
    readonly providers: ReadonlyArray<{ readonly name: string; readonly cost: number }>;
    readonly classes: ReadonlyArray<{ readonly cls: CostClass; readonly cost: number }>;
    readonly links: readonly ClassFlowLink[];
}

/** 供应商 → **归因细分**（新能力分类）的流向聚合 */
export function aggregateFlowByClass(rows: readonly CostRow[]): ClassFlowAggregate {
    const linkMap = new Map<string, { provider: string; cls: CostClass; cost: number; wasted: number; n: number }>();
    for (const r of rows) {
        const key = `${r.provider}\u0000${r.cls}`;
        const cur = linkMap.get(key);
        if (cur === undefined) {
            linkMap.set(key, { provider: r.provider, cls: r.cls, cost: r.cost, wasted: r.wasted ?? 0, n: 1 });
        } else {
            cur.cost += r.cost;
            cur.wasted += r.wasted ?? 0;
            cur.n += 1;
        }
    }
    const links = [...linkMap.values()];
    const prov = new Map<string, number>();
    const cls = new Map<CostClass, number>();
    for (const l of links) {
        prov.set(l.provider, (prov.get(l.provider) ?? 0) + l.cost);
        cls.set(l.cls, (cls.get(l.cls) ?? 0) + l.cost);
    }
    return {
        providers: [...prov.entries()].map(([name, cost]) => ({ name, cost })).sort((a, b) => b.cost - a.cost),
        classes: CLASS_ORDER.filter((c) => cls.has(c)).map((c) => ({ cls: c, cost: cls.get(c) ?? 0 })),
        links,
    };
}

export interface Kpis {
    readonly cost: number;
    readonly wasted: number;
    readonly n: number;
    readonly missCount: number;
    /** 我们破坏缓存（bug）：有 currentVersion 时只算**当前版本**的（历史版本的另计入 selfHistoryCount） */
    readonly selfCount: number;
    readonly selfWasted: number;
    readonly selfHistoryCount: number;
    readonly selfHistoryWasted: number;
    readonly providerCount: number;
    readonly providerWasted: number;
    /** 已知换段（合法换段）：次数 / 多付 / 按语义细分 */
    readonly knownResetCount: number;
    readonly knownResetWasted: number;
    readonly knownResetByKind: Readonly<Record<ResetKind, number>>;
}

export function kpisOf(rows: readonly CostRow[], options: { currentVersion?: string } = {}): Kpis {
    let cost = 0;
    let wasted = 0;
    let missCount = 0;
    let selfCount = 0;
    let selfWasted = 0;
    let selfHistoryCount = 0;
    let selfHistoryWasted = 0;
    let providerCount = 0;
    let providerWasted = 0;
    let knownResetCount = 0;
    let knownResetWasted = 0;
    const knownResetByKind: Record<ResetKind, number> = {
        compact: 0,
        'uncontrolled-change': 0,
        'help-changed': 0,
        'strategy-changed': 0,
        'model-changed': 0,
        reset: 0,
        other: 0,
    };
    for (const r of rows) {
        cost += r.cost;
        wasted += r.wasted ?? 0;
        if (r.hitKind !== 'hit') missCount += 1;
        if (r.attr === 'self') {
            // 有当前版本时：只认当前版本的 bug（旧版本的算历史，不报警）；无版本概念时全部算当前
            const current = options.currentVersion === undefined || r.appVersion === options.currentVersion;
            if (current) {
                selfCount += 1;
                selfWasted += r.wasted ?? 0;
            } else {
                selfHistoryCount += 1;
                selfHistoryWasted += r.wasted ?? 0;
            }
        } else if (r.attr === 'provider') {
            providerCount += 1;
            providerWasted += r.wasted ?? 0;
        } else if (r.attr === 'known-reset') {
            knownResetCount += 1;
            knownResetWasted += r.wasted ?? 0;
            const k = resetKindOf(r);
            knownResetByKind[k] = (knownResetByKind[k] ?? 0) + 1;
        }
    }
    return {
        cost,
        wasted,
        n: rows.length,
        missCount,
        selfCount,
        selfWasted,
        selfHistoryCount,
        selfHistoryWasted,
        providerCount,
        providerWasted,
        knownResetCount,
        knownResetWasted,
        knownResetByKind,
    };
}

// ---------- 未命中口径拆分（#272 u8）：正常未命中 vs 服务器缓存过期 ----------
//
// 把每条的「未命中部分」（多付 wasted + 未命中 input 份额）分进互斥的桶：
//   · fresh     正常未命中：持续工作 / 每步增量（同轮内、短间隔、命中行剩的少量新内容）
//   · expired   服务器缓存过期：非命中、跨轮、隔了 ≥ TTL（短 TTL 外部失效）→ 外部浪费
//   · compact   压缩换段（known-reset:compact）
//   · other-reset 其它已知换段（known-reset 其它语义）
//   · self      我们破坏缓存（bug）
// 全部行恰好进一个桶 ⇒ 各桶 wasted 之和 = kpis.wasted。

export type WasteBucket = 'fresh' | 'expired' | 'compact' | 'other-reset' | 'self';

export const WASTE_BUCKET_ORDER: readonly WasteBucket[] = ['fresh', 'expired', 'compact', 'other-reset', 'self'];

export const WASTE_BUCKET_LABEL: Record<WasteBucket, string> = {
    fresh: '正常未命中（每步增量）',
    expired: '服务器缓存过期（短 TTL）',
    compact: '压缩换段',
    'other-reset': '其它换段',
    self: '我们破坏缓存（bug）',
};

export const WASTE_BUCKET_VAR: Record<WasteBucket, string> = {
    fresh: '--chart-4',
    expired: '--warning',
    compact: '--chart-3',
    'other-reset': '--muted-foreground',
    self: '--destructive',
};

/** 未声明 TTL 的 provider 的默认阈值（5 分钟）——与上游 `cacheTtlLowerOf` 缺省一致 */
export const DEFAULT_CACHE_TTL_MIN = 5;
/** 上游声明过的 TTL（opencode-go 40m；与 server cache-state 表一致） */
export const DECLARED_CACHE_TTL_MIN: Readonly<Record<string, number>> = {
    'opencode-go': 40,
};

/** 缺省 TTL（ms）：按 provider 的声明 TTL 下界；没声明 = 5 分钟 */
export function defaultCacheTtlMsOf(provider?: string | null): number {
    const declared = DECLARED_CACHE_TTL_MIN[provider ?? ''];
    return (declared ?? DEFAULT_CACHE_TTL_MIN) * 60_000;
}

/** 单条请求的未命中桶（互斥） */
export function wasteBucketOf(
    row: Pick<CostRow, 'attr' | 'hitKind' | 'sameTurn' | 'gapMin' | 'knownResetKind' | 'knownReset' | 'provider'>,
    ttlMsOf: (provider: string) => number = defaultCacheTtlMsOf,
): WasteBucket {
    if (row.attr === 'self') return 'self';
    if (row.attr === 'known-reset') return resetKindOf(row) === 'compact' ? 'compact' : 'other-reset';
    if (row.hitKind !== 'hit' && !row.sameTurn && row.gapMin !== null && row.gapMin > 0) {
        if (row.gapMin * 60_000 >= ttlMsOf(row.provider)) return 'expired';
    }
    return 'fresh';
}

export interface WasteBucketStat {
    readonly bucket: WasteBucket;
    readonly n: number;
    readonly cost: number;
    readonly wasted: number;
    /** 未命中 input = inputTokens − cacheReadTokens */
    readonly missTokens: number;
    readonly inputTokens: number;
    readonly cacheReadTokens: number;
    /** token 加权缓存命中率 = cacheReadTokens / inputTokens */
    readonly hitRatio: number;
    /** 未命中占比 = missTokens / inputTokens（= 1 − hitRatio） */
    readonly missRatio: number;
    /** 该桶多付占全部多付的比例 = wasted / Σwasted */
    readonly wastedShare: number;
}

/** 按未命中桶聚合（固定输出全部五桶，顺序同 WASTE_BUCKET_ORDER） */
export function aggregateByWaste(
    rows: readonly CostRow[],
    ttlMsOf: (provider: string) => number = defaultCacheTtlMsOf,
): WasteBucketStat[] {
    const acc = new Map<WasteBucket, { n: number; cost: number; wasted: number; input: number; cacheRead: number }>();
    for (const b of WASTE_BUCKET_ORDER) acc.set(b, { n: 0, cost: 0, wasted: 0, input: 0, cacheRead: 0 });
    for (const r of rows) {
        const g = acc.get(wasteBucketOf(r, ttlMsOf))!;
        g.n += 1;
        g.cost += r.cost;
        g.wasted += r.wasted ?? 0;
        g.input += r.inputTokens;
        g.cacheRead += r.cacheReadTokens;
    }
    const totalWasted = [...acc.values()].reduce((s, g) => s + g.wasted, 0);
    return WASTE_BUCKET_ORDER.map((bucket) => {
        const g = acc.get(bucket)!;
        const miss = Math.max(0, g.input - g.cacheRead);
        return {
            bucket,
            n: g.n,
            cost: g.cost,
            wasted: g.wasted,
            missTokens: miss,
            inputTokens: g.input,
            cacheReadTokens: g.cacheRead,
            hitRatio: g.input > 0 ? g.cacheRead / g.input : 0,
            missRatio: g.input > 0 ? miss / g.input : 0,
            wastedShare: totalWasted > 0 ? g.wasted / totalWasted : 0,
        };
    });
}

/** 比例指标（费用页 KPI）：命中率 / 未命中占比 / 异常过期占比 / 压缩占比 */
export interface CostRatios {
    /** token 加权缓存命中率 = ΣcacheRead / Σinput */
    readonly hitRatio: number;
    /** 未命中占比 = 1 − hitRatio */
    readonly missRatio: number;
    /** 异常过期占比 = expiredWasted / Σwasted（多付里服务器缓存过期占多少） */
    readonly expiredRatio: number;
    /** 压缩占比 = compactWasted / Σwasted */
    readonly compactRatio: number;
    /** 正常未命中占比 = freshWasted / Σwasted */
    readonly freshRatio: number;
    /** 我们自己破坏缓存（bug）占比 = selfWasted / Σwasted */
    readonly selfRatio: number;
}

export function ratiosOfWaste(stats: readonly WasteBucketStat[]): CostRatios {
    const wasted = stats.reduce((s, g) => s + g.wasted, 0);
    const input = stats.reduce((s, g) => s + g.inputTokens, 0);
    const cacheRead = stats.reduce((s, g) => s + g.cacheReadTokens, 0);
    const share = (bucket: WasteBucket): number => {
        const w = stats.find((g) => g.bucket === bucket)?.wasted ?? 0;
        return wasted > 0 ? w / wasted : 0;
    };
    const hitRatio = input > 0 ? cacheRead / input : 0;
    return {
        hitRatio,
        missRatio: input > 0 ? 1 - hitRatio : 0,
        expiredRatio: share('expired'),
        compactRatio: share('compact'),
        freshRatio: share('fresh'),
        selfRatio: share('self'),
    };
}

// ---------- 时间序列（#272 u8）：按小时 / 按日聚合（花费 + 未命中拆分 + 比例） ----------

export type TrendUnit = 'hour' | 'day';

export interface CostTrendBucket {
    /** 桶起点（本地时区整点 / 零点 ms） */
    readonly t: number;
    readonly n: number;
    readonly cost: number;
    readonly wasted: number;
    /** 命中部分成本 = cost − wasted（不低于 0） */
    readonly hitCost: number;
    readonly inputTokens: number;
    readonly cacheReadTokens: number;
    readonly freshWasted: number;
    readonly expiredWasted: number;
    readonly compactWasted: number;
    readonly otherResetWasted: number;
    readonly selfWasted: number;
}

/** 桶起点：本地时区整点 / 零点（与界面 timeStr 的本地口径一致） */
export function trendBucketStart(at: number, unit: TrendUnit): number {
    const d = new Date(at);
    if (unit === 'day') return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()).getTime();
}

/** 按小时 / 日聚合成时间序列（按时间正序；空桶不补） */
export function trendBucketsOf(
    rows: readonly CostRow[],
    unit: TrendUnit,
    ttlMsOf: (provider: string) => number = defaultCacheTtlMsOf,
): CostTrendBucket[] {
    const acc = new Map<number, {
        n: number;
        cost: number;
        wasted: number;
        input: number;
        cacheRead: number;
        fresh: number;
        expired: number;
        compact: number;
        otherReset: number;
        self: number;
    }>();
    for (const r of rows) {
        const t = trendBucketStart(r.at, unit);
        let g = acc.get(t);
        if (g === undefined) {
            g = { n: 0, cost: 0, wasted: 0, input: 0, cacheRead: 0, fresh: 0, expired: 0, compact: 0, otherReset: 0, self: 0 };
            acc.set(t, g);
        }
        const w = r.wasted ?? 0;
        g.n += 1;
        g.cost += r.cost;
        g.wasted += w;
        g.input += r.inputTokens;
        g.cacheRead += r.cacheReadTokens;
        const bucket = wasteBucketOf(r, ttlMsOf);
        if (bucket === 'fresh') g.fresh += w;
        else if (bucket === 'expired') g.expired += w;
        else if (bucket === 'compact') g.compact += w;
        else if (bucket === 'other-reset') g.otherReset += w;
        else g.self += w;
    }
    return [...acc.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([t, g]) => ({
            t,
            n: g.n,
            cost: g.cost,
            wasted: g.wasted,
            hitCost: Math.max(0, g.cost - g.wasted),
            inputTokens: g.input,
            cacheReadTokens: g.cacheRead,
            freshWasted: g.fresh,
            expiredWasted: g.expired,
            compactWasted: g.compact,
            otherResetWasted: g.otherReset,
            selfWasted: g.self,
        }));
}

/** 一个趋势桶的比例指标（与 ratiosOfWaste 同口径） */
export function trendRatiosOf(b: CostTrendBucket): Pick<CostRatios, 'hitRatio' | 'missRatio' | 'expiredRatio' | 'compactRatio'> {
    const hitRatio = b.inputTokens > 0 ? b.cacheReadTokens / b.inputTokens : 0;
    return {
        hitRatio,
        missRatio: b.inputTokens > 0 ? 1 - hitRatio : 0,
        expiredRatio: b.wasted > 0 ? b.expiredWasted / b.wasted : 0,
        compactRatio: b.wasted > 0 ? b.compactWasted / b.wasted : 0,
    };
}

// ---------- 格式化（与 demo 同口径） ----------

export function money(x: number): string {
    return x >= 1 ? `$${x.toFixed(2)}` : `$${x.toFixed(4)}`;
}

export function money3(x: number): string {
    return `$${x.toFixed(3)}`;
}

export function num(x: number): string {
    return Math.round(x).toLocaleString('en-US');
}

export function pct(x: number): string {
    if (!Number.isFinite(x)) return '—';
    return `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;
}

const pad = (n: number): string => String(n).padStart(2, '0');

export function timeStr(ms: number | null | undefined): string {
    if (ms === null || ms === undefined) return '—';
    const d = new Date(ms);
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fullTime(ms: number): string {
    const d = new Date(ms);
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** 给 agent 的查询串（数据行详情里的 SQL 块） */
export function sqlFor(r: CostRow): string {
    return [
        '-- 这一条请求（agent_turn_requests）',
        `select * from agent_turn_requests where id = ${String(r.id)};`,
        '-- 这一轮（全部 step）',
        'select id, step, input_tokens, output_tokens, cache_read_tokens, cost, at, status from agent_turn_requests',
        ` where chat_id = '${r.chatId}' and turn_id = '${r.turnId}' order by step, id;`,
    ].join('\n');
}

/** 一位小数、去掉 `.0`（1.0 → 1，1.5 → 1.5） */
const trim1 = (x: number): string => {
    const s = x.toFixed(1);
    return s.endsWith('.0') ? s.slice(0, -2) : s;
};

/**
 * 分钟数 → 通用中文词（45 秒 / 20 分钟 / 1.5 小时 / 2 天）。
 * 不用 `20m` / `1.5h` / `1.2s` 这类 SI 简写（2026-12-19 用户：改成通用标准词汇）。
 */
export function durationWords(minutes: number): string {
    if (!Number.isFinite(minutes)) return '—';
    const abs = Math.abs(minutes);
    if (abs < 1) return `${trim1(abs * 60)} 秒`;
    if (abs < 60) return `${trim1(abs)} 分钟`;
    if (abs < 1440) return `${trim1(abs / 60)} 小时`;
    return `${trim1(abs / 1440)} 天`;
}

/**
 * 毫秒数 → 通用中文词（**毫秒入参的调用点一律走它**，别再拿 durationWords 直接喂毫秒）：
 * 1 秒以内说毫秒（压缩 16–90ms 显示「50 毫秒」，不是「0.1 秒」），以上接 durationWords。
 */
export function durationMsWords(ms: number): string {
    if (!Number.isFinite(ms)) return '—';
    const abs = Math.abs(ms);
    if (abs < 1000) return `${trim1(abs)} 毫秒`;
    return durationWords(abs / 60_000);
}

/**
 * 金额刻度（图轴）：通用美元写法（$0.02 / $0.2 / $2），
 * 不走 Plot 默认 SI 刻度（会把 0.02 写成 `20m`，看着像 20 分钟）。
 */
export function usdTick(d: number): string {
    if (!Number.isFinite(d)) return '';
    if (d === 0) return '$0';
    const abs = Math.abs(d);
    return `$${String(abs >= 1 ? Number(d.toPrecision(3)) : Number(d.toPrecision(2)))}`;
}

export function rangeLabel(range: readonly [number, number] | null): string {
    if (range === null) return '全段（默认）';
    return `${timeStr(range[0])} → ${timeStr(range[1])}（${durationWords((range[1] - range[0]) / 60_000)}）`;
}

// ---------- 服务端视图：列式紧凑传输 / 采样 / 冷却分箱 / 排序（server 与 UI 共用，纯函数） ----------

/** 列式传输块：cols[i] 列名，data[i] 是该列全部行的值（缺省写 null） */
export interface CompactBlock {
    readonly cols: readonly string[];
    readonly data: readonly (readonly unknown[])[];
}

/** 把行对象数组编成列式（去掉每条重复的 key；服务端用） */
export function encodeCompact<T extends object>(rows: readonly T[], cols: readonly string[]): CompactBlock {
    const recs = rows as readonly Record<string, unknown>[];
    return {
        cols,
        data: cols.map((c) => recs.map((r) => (r[c] === undefined ? null : r[c]))),
    };
}

/** 列式块 → 记录数组（未收录的字段缺席；客户端解码用） */
export function decodeCompact(block: CompactBlock): Array<Record<string, unknown>> {
    const n = block.data[0]?.length ?? 0;
    const out: Array<Record<string, unknown>> = [];
    for (let i = 0; i < n; i += 1) {
        const o: Record<string, unknown> = {};
        for (let c = 0; c < block.cols.length; c += 1) {
            o[block.cols[c]!] = block.data[c]?.[i] ?? null;
        }
        out.push(o);
    }
    return out;
}

/** 请求明细的列（服务端分页用；cost-monitor 客户端与 server 同一份） */
export const REQUEST_COLUMNS = [
    'id',
    'chatId',
    'botId',
    'turn',
    'turnId',
    'step',
    'kind',
    'modelKey',
    'account',
    'accountId',
    'provider',
    'model',
    'inputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'cost',
    'durationMs',
    'status',
    'finishReason',
    'at',
    'startedAt',
    'startedAtEstimated',
    'hitRatio',
    'attr',
    'knownReset',
    'knownResetKind',
    'appVersion',
    'cmpState',
    'diffText',
    'gapMin',
    'sameTurn',
    'appended',
    'prevLen',
    'hitCost',
    'wasted',
] as const;

/** 图表散点用的列（只带图 / hover / 选中需要字段；不带 diffText 等长文本） */
export const POINT_COLUMNS = [
    'id',
    'chatId',
    'botId',
    'turn',
    'turnId',
    'step',
    'modelKey',
    'provider',
    'model',
    'account',
    'inputTokens',
    'outputTokens',
    'cacheReadTokens',
    'cacheWriteTokens',
    'cost',
    'durationMs',
    'status',
    'finishReason',
    'at',
    'startedAt',
    'appVersion',
    'hitRatio',
    'attr',
    'knownReset',
    'knownResetKind',
    'gapMin',
    'sameTurn',
    'hitCost',
    'wasted',
] as const;

const strOrUndef = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const numOrUndef = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 列式记录 → CostRequest（缺省字段补默认 / null 归一成 undefined；客户端解码用） */
export function requestFromCompact(rec: Record<string, unknown>): CostRequest {
    const env = '';
    const out: CostRequest = {
        id: Number(rec.id ?? 0),
        chatId: String(rec.chatId ?? ''),
        ...(strOrUndef(rec.botId) === undefined ? {} : { botId: strOrUndef(rec.botId) }),
        turn: Number(rec.turn ?? 0),
        turnId: String(rec.turnId ?? ''),
        step: Number(rec.step ?? 0),
        kind: rec.kind === 'vision' ? 'vision' : rec.kind === 'summary' ? 'summary' : 'main',
        modelKey: typeof rec.modelKey === 'string' ? rec.modelKey : null,
        account: String(rec.account ?? env),
        ...(strOrUndef(rec.accountId) === undefined ? {} : { accountId: strOrUndef(rec.accountId) }),
        provider: String(rec.provider ?? ''),
        model: String(rec.model ?? ''),
        inputTokens: Number(rec.inputTokens ?? 0),
        outputTokens: Number(rec.outputTokens ?? 0),
        cacheReadTokens: Number(rec.cacheReadTokens ?? 0),
        cacheWriteTokens: Number(rec.cacheWriteTokens ?? 0),
        cost: Number(rec.cost ?? 0),
        durationMs: Number(rec.durationMs ?? 0),
        status: String(rec.status ?? ''),
        finishReason: String(rec.finishReason ?? ''),
        at: Number(rec.at ?? 0),
        ...(numOrUndef(rec.startedAt) === undefined ? {} : { startedAt: numOrUndef(rec.startedAt) }),
        ...(rec.startedAtEstimated === true ? { startedAtEstimated: true } : {}),
        hitRatio: Number(rec.hitRatio ?? 0),
        attr: (typeof rec.attr === 'string' ? rec.attr : 'unknown') as CostAttr,
        ...(strOrUndef(rec.knownReset) === undefined ? {} : { knownReset: strOrUndef(rec.knownReset) }),
        ...(strOrUndef(rec.knownResetKind) === undefined ? {} : { knownResetKind: strOrUndef(rec.knownResetKind) }),
        ...(strOrUndef(rec.appVersion) === undefined ? {} : { appVersion: strOrUndef(rec.appVersion) }),
        cmpState: String(rec.cmpState ?? ''),
        diffText: String(rec.diffText ?? ''),
        gapMin: numOrNull(rec.gapMin),
        sameTurn: rec.sameTurn === true,
        appended: numOrNull(rec.appended),
        prevLen: numOrNull(rec.prevLen),
        hitCost: numOrNull(rec.hitCost),
        wasted: numOrNull(rec.wasted),
    };
    return out;
}

/** 列式请求页 → CostRow[]（带 chats 名字表补全；**保持服务端排好的顺序**，这里不重排） */
export function decodeRequestBlock(
    block: CompactBlock,
    chats: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): CostRow[] {
    const nameById = new Map(chats.map((c) => [c.id, c.name]));
    return decodeCompact(block).map((rec) => enrichRow(requestFromCompact(rec), nameById));
}

/** 列式图表点 → CostRow[]（点块字段少，缺的字段补默认） */
export function decodePointBlock(
    block: CompactBlock,
    chats: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): CostRow[] {
    return decodeRequestBlock(block, chats);
}

/** 清掉派生字段，只留 CostRequest（服务端返回单条详情时用） */
export function plainRequest(r: CostRequest): CostRequest {
    const rec: Record<string, unknown> = {};
    for (const c of REQUEST_COLUMNS) {
        const v = (r as unknown as Record<string, unknown>)[c];
        if (v !== undefined) rec[c] = v;
    }
    return requestFromCompact(rec);
}

/**
 * 图表降采样（服务端）：总点数 ≤ cap。
 * 优先保留非命中（要看的），命中等距采样；首尾必留（时间轴范围）。
 */
export function downsampleForPlot(rows: readonly CostRow[], cap: number): readonly CostRow[] {
    if (rows.length <= cap) return rows;
    const chosen = new Set<number>([0, rows.length - 1]);
    const pickEvenly = (indices: number[], budget: number): void => {
        if (budget <= 0 || indices.length === 0) return;
        if (indices.length <= budget) {
            for (const i of indices) chosen.add(i);
            return;
        }
        const stride = indices.length / budget;
        for (let k = 0; k < budget; k += 1) {
            chosen.add(indices[Math.min(indices.length - 1, Math.floor(k * stride))]!);
        }
    };
    const nonHit: number[] = [];
    const hit: number[] = [];
    for (let i = 0; i < rows.length; i += 1) {
        (rows[i]!.hitKind === 'hit' ? hit : nonHit).push(i);
    }
    const nonHitBudget = Math.min(nonHit.length, Math.max(1, Math.floor(cap * 0.7)));
    pickEvenly(nonHit, nonHitBudget);
    const remaining = Math.max(0, cap - chosen.size);
    pickEvenly(
        hit.filter((i) => !chosen.has(i)),
        remaining,
    );
    return [...chosen]
        .sort((a, b) => a - b)
        .map((i) => rows[i]!);
}

// ---------- 冷却时间分箱 / 归因（服务端算好回给图；口径与 derive 顶层一致） ----------

/** 分箱边界（分钟）：log 等距覆盖 3s – 14d（含同轮内的秒级间隔） */
export const GAP_BIN_EDGES = [0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 40, 60, 120, 240, 480, 1440, 4320, 20160] as const;

export interface GapBin {
    readonly x: number;
    readonly from: number;
    readonly to: number;
    readonly n: number;
    readonly hitRate: number;
    readonly wasted: number;
}

/** 按间隔 log 分箱聚合（token 加权命中率） */
export function gapBins(rows: readonly CostRow[]): GapBin[] {
    const acc = GAP_BIN_EDGES.map(() => ({ n: 0, input: 0, cacheRead: 0, wasted: 0 }));
    for (const r of rows) {
        if (r.gapMin === null || r.gapMin <= 0) continue;
        const g = r.gapMin;
        // 二分找第一个 > g 的边界（分箱 [edge[i-1], edge[i])）
        let lo = 0;
        let hi = GAP_BIN_EDGES.length - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (GAP_BIN_EDGES[mid]! > g) hi = mid;
            else lo = mid + 1;
        }
        if (g >= GAP_BIN_EDGES[GAP_BIN_EDGES.length - 1]!) continue;
        const b = acc[lo]!;
        b.n += 1;
        b.input += r.inputTokens;
        b.cacheRead += r.cacheReadTokens;
        b.wasted += r.wasted ?? 0;
    }
    const out: GapBin[] = [];
    for (let i = 0; i < GAP_BIN_EDGES.length; i += 1) {
        const b = acc[i]!;
        if (b.n === 0) continue;
        const from = i === 0 ? 0 : GAP_BIN_EDGES[i - 1]!;
        const to = GAP_BIN_EDGES[i]!;
        out.push({
            x: Math.sqrt(Math.max(from, 0.01) * to),
            from,
            to,
            n: b.n,
            hitRate: b.input > 0 ? b.cacheRead / b.input : 0,
            wasted: b.wasted,
        });
    }
    return out;
}

/** 按间隔档 × 归因的多付拆分（GapCauseBars 直接用） */
export interface GapCauseCell {
    readonly attr: CostAttr;
    readonly n: number;
    readonly wasted: number;
}
export interface GapCauseRow {
    readonly bucket: GapBucket;
    readonly cells: readonly GapCauseCell[];
    readonly wasted: number;
}

const GAP_CAUSE_ATTRS: readonly CostAttr[] = ['provider', 'known-reset', 'self', 'unknown'];

export function gapCausesOf(rows: readonly CostRow[]): GapCauseRow[] {
    const acc = new Map<GapBucket, Map<CostAttr, { n: number; wasted: number }>>();
    for (const r of rows) {
        const bucket = gapBucketOf(r);
        let m = acc.get(bucket);
        if (m === undefined) {
            m = new Map();
            acc.set(bucket, m);
        }
        const cur = m.get(r.attr) ?? { n: 0, wasted: 0 };
        m.set(r.attr, { n: cur.n + 1, wasted: cur.wasted + (r.wasted ?? 0) });
    }
    return GAP_BUCKET_ORDER.flatMap((bucket) => {
        const m = acc.get(bucket);
        if (m === undefined) return [];
        const cells = GAP_CAUSE_ATTRS.filter((a) => (m.get(a)?.n ?? 0) > 0).map((attr) => ({
            attr,
            n: m.get(attr)!.n,
            wasted: m.get(attr)!.wasted,
        }));
        if (cells.length === 0) return [];
        return [{ bucket, cells, wasted: cells.reduce((s, c) => s + c.wasted, 0) }];
    });
}

/** 逐请求明细排序键（与表格列头一致） */
export type CostRequestSortKey =
    | 'at'
    | 'chatName'
    | 'provider'
    | 'appVersion'
    | 'step'
    | 'inputTokens'
    | 'hitRatio'
    | 'cost'
    | 'attr';

export const REQUEST_SORT_KEYS: readonly CostRequestSortKey[] = [
    'at',
    'chatName',
    'provider',
    'appVersion',
    'step',
    'inputTokens',
    'hitRatio',
    'cost',
    'attr',
];

export function sortValueOf(r: CostRow, key: CostRequestSortKey): number | string {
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

export function sortCostRows(
    rows: readonly CostRow[],
    key: CostRequestSortKey,
    dir: 'asc' | 'desc',
): CostRow[] {
    const mul = dir === 'asc' ? 1 : -1;
    return rows.slice().sort((a, b) => {
        const av = sortValueOf(a, key);
        const bv = sortValueOf(b, key);
        const cmp = typeof av === 'number' && typeof bv === 'number' ? av - bv : String(av).localeCompare(String(bv), 'zh');
        return cmp !== 0 ? cmp * mul : a.id - b.id;
    });
}

// ---------- 服务端视图的契约（/api/cost/overview、/api/cost/requests） ----------

/**
 * 压缩触发快照（Work #350 u4）：「TTL 参考线 + 当前 gap 位置 + 判定条件」。
 * 与后端 `TurnEngine.triggerSnapshot` / 手工压缩面板同一份数据（只在 scope=chat 时给）。
 */
export interface GapTriggers {
    readonly watermark: {
        readonly usedTokens: number;
        readonly triggerTokens?: number;
        readonly windowTokens?: number;
        readonly ceilingRatio: number;
    };
    readonly cacheTtl: {
        readonly idleMs?: number;
        readonly ttlMs?: number;
        readonly ttlSource: 'estimated' | 'fallback';
        readonly tokens: number;
        readonly minTokens: number;
    };
    readonly cacheHitDrop: {
        readonly missProb?: number;
        readonly threshold: number;
        readonly bucketHitRate?: number;
        readonly tokens: number;
        readonly minTokens: number;
    };
}

export interface CostOverviewData {
    readonly generatedAt: number;
    readonly scope: 'chat' | 'all';
    readonly chatId: string | null;
    readonly chats: ReadonlyArray<{ readonly id: string; readonly name: string }>;
    readonly currentVersion?: string;
    readonly currentCommit?: string;
    /** 档位内全部请求数（未套筛选） */
    readonly allCount: number;
    /** 当前筛选下（时段 + 归因点选）请求数 */
    readonly filteredCount: number;
    readonly providers: readonly string[];
    readonly models: readonly string[];
    readonly versionKeys: readonly string[];
    readonly effectiveVersion: string;
    readonly versionStats: readonly CostVersionStat[];
    readonly kpis: Kpis;
    readonly legendClasses: readonly CostClass[];
    readonly bug: {
        readonly count: number;
        readonly wasted: number;
        readonly historyCount: number;
        /** 花费最高的 ≤20 条（给「复制 bug 报告」） */
        readonly sample: readonly CostRequest[];
    };
    readonly timeBounds: readonly [number, number] | null;
    readonly timePoints: CompactBlock;
    readonly scatterPoints: CompactBlock;
    readonly flow: ClassFlowAggregate;
    readonly composition: readonly ClassAggregate[];
    readonly gap: {
        readonly points: CompactBlock;
        readonly bins: readonly GapBin[];
        readonly stats: readonly GapBucketStat[];
        readonly causes: readonly GapCauseRow[];
        readonly attrCounts: Readonly<Record<string, number>>;
        readonly sameTurnCount: number;
        readonly noGap: number;
        /** 压缩触发快照（Work #350 u4；scope=chat 时后端附上；TTL 参考线 / 当前 gap / 条件） */
        readonly triggers?: GapTriggers;
    };
    readonly compactions: ReadonlyArray<CostContextSegment & { readonly compaction: NonNullable<CostContextSegment['compaction']> }>;
    readonly totalUnpriced?: number;
    /** 未命中口径拆分（#272 u8）：正常未命中 / 服务器缓存过期 / 压缩等（当前筛选 = catRows 口径） */
    readonly waste?: readonly WasteBucketStat[];
    /** 时间序列（#272 u8）：按小时 / 按日（全局时间轴，时间窗不裁剪） */
    readonly trend?: {
        readonly daily: readonly CostTrendBucket[];
        readonly hourly: readonly CostTrendBucket[];
    };
}

export interface CostRequestsPage {
    readonly total: number;
    readonly page: number;
    readonly pageSize: number;
    readonly pageCount: number;
    readonly block: CompactBlock;
}

export interface CostRequestDetailData {
    readonly row: CostRequest;
    readonly turnRows: readonly CostRequest[];
}
