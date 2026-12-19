// derive.ts —— 花费分析的纯函数：行补全 / 过滤 / 聚合 / 格式化。
//
// 这些口径写进纯函数是为了可单测，也为了「图表 / 表 / 详情」读的是同一份判断。

import type { CostAnalysisData, CostAttr, CostRequest } from './types';

export type HitKind = 'hit' | 'partial' | 'miss';

/** 一个请求 + 派生展示字段 */
export interface CostRow extends CostRequest {
    readonly date: Date;
    readonly hitKind: HitKind;
    readonly chatName: string;
    readonly modelShort: string;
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
        .map((r): CostRow => ({
            ...r,
            date: new Date(r.at),
            hitKind: hitKindOf(r.hitRatio),
            chatName: nameById.get(r.chatId) ?? r.chatId,
            modelShort: r.model.includes('/') ? (r.model.split('/').pop() ?? r.model) : r.model,
        }))
        .sort((a, b) => a.at - b.at || a.id - b.id);
}

export interface RowFilters {
    provider: string;
    model: string;
    range: readonly [number, number] | null;
}

/** 供应商 / 模型 / 时间窗过滤（三张剖面图与表格共用这一段） */
export function filterRows(rows: readonly CostRow[], f: RowFilters): CostRow[] {
    return rows.filter(
        (r) =>
            (f.provider === '' || r.provider === f.provider) &&
            (f.model === '' || r.modelKey === f.model) &&
            (f.range === null || (r.at >= f.range[0] && r.at <= f.range[1])),
    );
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
    /** 点柱过滤：归因 / 供应商 */
    readonly cat: { readonly field: 'attr' | 'provider'; readonly value: string } | null;
    /** 散点框选区域 */
    readonly region: ScatterRegion | null;
}

/** 表格 / 详情用的行（在时间窗过滤之后再套点选条件） */
export function selectRows(rows: readonly CostRow[], sel: RowSelectors): CostRow[] {
    return rows.filter((r) => {
        if (sel.cat !== null) {
            const v = sel.cat.field === 'attr' ? r.attr : r.provider;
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

export interface Kpis {
    readonly cost: number;
    readonly wasted: number;
    readonly n: number;
    readonly missCount: number;
    readonly selfCount: number;
    readonly selfWasted: number;
    readonly providerCount: number;
    readonly providerWasted: number;
}

export function kpisOf(rows: readonly CostRow[]): Kpis {
    let cost = 0;
    let wasted = 0;
    let missCount = 0;
    let selfCount = 0;
    let selfWasted = 0;
    let providerCount = 0;
    let providerWasted = 0;
    for (const r of rows) {
        cost += r.cost;
        wasted += r.wasted ?? 0;
        if (r.hitKind !== 'hit') missCount += 1;
        if (r.attr === 'self') {
            selfCount += 1;
            selfWasted += r.wasted ?? 0;
        } else if (r.attr === 'provider') {
            providerCount += 1;
            providerWasted += r.wasted ?? 0;
        }
    }
    return { cost, wasted, n: rows.length, missCount, selfCount, selfWasted, providerCount, providerWasted };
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

export function rangeLabel(range: readonly [number, number] | null): string {
    if (range === null) return '全段（默认）';
    const h = ((range[1] - range[0]) / 3_600_000).toFixed(1);
    return `${timeStr(range[0])} → ${timeStr(range[1])}（${h}h）`;
}
