// api.ts —— 花费分析页面与服务端的取数层（#272 性能优化）。
//
// 页面不再拉 /api/cost/analysis 的全量逐请求（59MB / 7.6 万行）；改成三类小请求：
//   · /api/cost/overview —— 服务端过滤 + 聚合后的图表总览（图点列式紧凑块，几百~几千点）
//   · /api/cost/requests —— 逐请求明细：服务端过滤/排序/分页，回当前页 50 行的列式块
//   · /api/cost/request  —— 单条请求 + 同一轮各 step（选中详情）
//
// 响应里的列式块 { cols, data } 在这里解码成 CostRow[]；过滤/聚合口径全在服务端（同一份 derive 纯函数）。

import {
    decodePointBlock,
    decodeRequestBlock,
    enrichRow,
    type CostOverviewData,
    type CostRequestDetailData,
    type CostRequestsPage,
    type CostRow,
    type ScatterRegion,
} from './derive';
import type { CostRequest, CostScope } from './types';

export interface CostApiFilters {
    readonly scope: CostScope;
    readonly chatId: string;
    readonly globalChatId: string;
    readonly provider: string;
    readonly model: string;
    /** '__current' / '__all' / 具体版本 key（原样传给服务端解析） */
    readonly version: string;
    readonly range: readonly [number, number] | null;
    readonly cat: { readonly field: 'attr' | 'provider' | 'class'; readonly value: string } | null;
    readonly region: ScatterRegion | null;
}

/** 档位 → scope/chat 查询参数（global 档 = 服务端 scope=chat 且 chat=globalChatId） */
export function scopeParams(f: Pick<CostApiFilters, 'scope' | 'chatId' | 'globalChatId'>): URLSearchParams {
    const q = new URLSearchParams();
    if (f.scope === 'all') {
        q.set('scope', 'all');
    } else {
        q.set('scope', 'chat');
        q.set('chat', f.scope === 'global' ? f.globalChatId : f.chatId);
    }
    return q;
}

/** 过滤条件 → 查询参数（overview 与 requests 共用；顺序固定，便于测试断言） */
export function filtersQuery(
    f: Pick<CostApiFilters, 'provider' | 'model' | 'version' | 'range' | 'cat' | 'region'>,
): URLSearchParams {
    const q = new URLSearchParams();
    if (f.provider !== '') q.set('provider', f.provider);
    if (f.model !== '') q.set('model', f.model);
    if (f.version !== '') q.set('version', f.version);
    if (f.range !== null) {
        q.set('from', String(f.range[0]));
        q.set('to', String(f.range[1]));
    }
    if (f.cat !== null) {
        q.set('catField', f.cat.field);
        q.set('catValue', f.cat.value);
    }
    if (f.region !== null) {
        q.set('regionX0', String(f.region.x0));
        q.set('regionX1', String(f.region.x1));
        q.set('regionY0', String(f.region.y0));
        q.set('regionY1', String(f.region.y1));
    }
    return q;
}

/** 解码后的总览：列式图点块 → CostRow[] */
export interface DecodedCostOverview extends Omit<CostOverviewData, 'timePoints' | 'scatterPoints' | 'gap'> {
    readonly timePoints: readonly CostRow[];
    readonly scatterPoints: readonly CostRow[];
    readonly gap: Omit<CostOverviewData['gap'], 'points'> & { readonly points: readonly CostRow[] };
}

export interface DecodedCostRequestsPage extends Omit<CostRequestsPage, 'block'> {
    readonly rows: readonly CostRow[];
}

export interface DecodedCostRequestDetail {
    readonly row: CostRow;
    readonly turnRows: readonly CostRow[];
}

export function costOverviewUrl(f: CostApiFilters): string {
    const q = scopeParams(f);
    for (const [k, v] of filtersQuery(f)) q.set(k, v);
    return `/api/cost/overview?${q.toString()}`;
}

export function costRequestsUrl(
    f: CostApiFilters,
    opts: { sort: string; dir: 'asc' | 'desc'; page: number; pageSize: number },
): string {
    const q = scopeParams(f);
    for (const [k, v] of filtersQuery(f)) q.set(k, v);
    q.set('sort', opts.sort);
    q.set('dir', opts.dir);
    q.set('page', String(opts.page));
    q.set('pageSize', String(opts.pageSize));
    return `/api/cost/requests?${q.toString()}`;
}

export function costRequestUrl(f: Pick<CostApiFilters, 'scope' | 'chatId' | 'globalChatId'>, id: number): string {
    const q = scopeParams(f);
    q.set('id', String(id));
    return `/api/cost/request?${q.toString()}`;
}

async function getJson<T>(f: typeof fetch, url: string): Promise<T> {
    const res = await f(url, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${String(res.status)}`);
    return (await res.json()) as T;
}

export async function fetchCostOverview(f: typeof fetch, filters: CostApiFilters): Promise<DecodedCostOverview> {
    const raw = await getJson<CostOverviewData>(f, costOverviewUrl(filters));
    const chats = raw.chats;
    return {
        ...raw,
        timePoints: decodePointBlock(raw.timePoints, chats),
        scatterPoints: decodePointBlock(raw.scatterPoints, chats),
        gap: {
            ...raw.gap,
            points: decodePointBlock(raw.gap.points, chats),
        },
    };
}

export async function fetchCostRequestsPage(
    f: typeof fetch,
    filters: CostApiFilters,
    opts: { sort: string; dir: 'asc' | 'desc'; page: number; pageSize: number },
    chats: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): Promise<DecodedCostRequestsPage> {
    const raw = await getJson<CostRequestsPage>(f, costRequestsUrl(filters, opts));
    return { ...raw, rows: decodeRequestBlock(raw.block, chats) };
}

export async function fetchCostRequestDetail(
    f: typeof fetch,
    filters: Pick<CostApiFilters, 'scope' | 'chatId' | 'globalChatId'>,
    id: number,
    chats: ReadonlyArray<{ readonly id: string; readonly name: string }>,
): Promise<DecodedCostRequestDetail> {
    const raw = await getJson<CostRequestDetailData>(f, costRequestUrl(filters, id));
    const nameById = new Map(chats.map((c) => [c.id, c.name]));
    const toRow = (r: CostRequest): CostRow => enrichRow(r, nameById);
    return { row: toRow(raw.row), turnRows: raw.turnRows.map(toRow) };
}
