// derive.ts —— 花费分析的纯函数：行补全 / 过滤 / 聚合 / 格式化。
//
// 这些口径写进纯函数是为了可单测，也为了「图表 / 表 / 详情」读的是同一份判断。
// 全部口径（与服务端 cost-analysis.ts 一套）见 `docs/cost-analysis.md`（#272 走查后写定）。

import type { CostAnalysisData, CostAttr, CostRequest, CostVersionStat } from './types';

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
    return CLASS_ORDER.map((cls) => {
        const rs = rows.filter((r) => r.cls === cls);
        return {
            cls,
            cost: rs.reduce((a, r) => a + r.cost, 0),
            wasted: rs.reduce((a, r) => a + (r.wasted ?? 0), 0),
            n: rs.length,
        };
    }).filter((g) => g.n > 0);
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

export function enrichRows(data: CostAnalysisData | null): CostRow[] {
    if (data === null) return [];
    const nameById = new Map(data.chats.map((c) => [c.id, c.name]));
    return data.requests
        .map(
            (r): CostRow => ({
                ...r,
                date: new Date(r.at),
                hitKind: hitKindOf(r.hitRatio),
                chatName: nameById.get(r.chatId) ?? r.chatId,
                modelShort: r.model.includes('/') ? (r.model.split('/').pop() ?? r.model) : r.model,
                cls: classOf(r),
                ...(r.attr === 'known-reset' ? { resetKind: resetKindOf(r) } : {}),
            }),
        )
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
export function versionKeyOf(version: string | undefined): string {
    return version === undefined || version === '' ? '__none' : version;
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
