// cost-test-server.ts —— 测试用的「迷你服务端」：把 /api/cost/overview /requests /request /backtest
// 模拟出来（和 apps/diy/server/cost-views.ts 同一套 derive 口径），让 UI 单测走真实的服务端视图契约。

import {
    aggregateByClass,
    aggregateByGap,
    aggregateByVersion,
    aggregateByWaste,
    aggregateFlowByClass,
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
    type CostRow,
    type CostRequestSortKey,
    type ScatterRegion,
} from '../src/derive';
import type { CostAnalysisData, CostRequest } from '../src/types';

interface Cat {
    field: 'attr' | 'provider' | 'class';
    value: string;
}

function qs(url: string): URLSearchParams {
    return new URL(url, 'http://test').searchParams;
}

function encodePoints(rows: readonly CostRow[]) {
    return encodeCompact(rows as unknown as Array<Record<string, unknown>>, POINT_COLUMNS);
}

export function makeCostServer(
    data: CostAnalysisData,
    options: { backtest?: unknown; urls?: string[] } = {},
): typeof fetch {
    const handle = (url: string): unknown => {
        options.urls?.push(url);
        if (url.startsWith('/api/cost/backtest')) {
            return { backtest: options.backtest };
        }
        const q = qs(url);
        const scope = q.get('scope') === 'all' ? 'all' : 'chat';
        const chat = q.get('chat') ?? '';
        const scopedRequests =
            scope === 'chat' ? data.requests.filter((r) => r.chatId === chat) : data.requests;
        const dataScoped: CostAnalysisData = {
            ...data,
            scope,
            chatId: scope === 'chat' ? chat : null,
            requests: scopedRequests,
        };
        const rows = enrichRows(dataScoped);
        const provider = q.get('provider') ?? '';
        const model = q.get('model') ?? '';
        const rawVersion = q.get('version') ?? '';
        const versionKeys = [...new Set(rows.map((r) => versionKeyOf(r.appVersion)))];
        let effectiveVersion = '';
        if (rawVersion === '__current') {
            effectiveVersion =
                data.currentVersion !== undefined && versionKeys.includes(data.currentVersion) ? data.currentVersion : '';
        } else if (rawVersion !== '__all' && rawVersion !== '') {
            effectiveVersion = rawVersion;
        }
        const fromRaw = q.get('from');
        const toRaw = q.get('to');
        const range: readonly [number, number] | null =
            fromRaw !== null && toRaw !== null && fromRaw !== '' && toRaw !== '' ? [Number(fromRaw), Number(toRaw)] : null;
        const catField = q.get('catField');
        const catValue = q.get('catValue');
        const cat: Cat | null =
            (catField === 'attr' || catField === 'provider' || catField === 'class') && catValue !== null && catValue !== ''
                ? { field: catField, value: catValue }
                : null;
        const x0 = q.get('regionX0');
        const x1 = q.get('regionX1');
        const y0 = q.get('regionY0');
        const y1 = q.get('regionY1');
        const region: ScatterRegion | null =
            x0 !== null && x1 !== null && y0 !== null && y1 !== null
                ? { x0: Number(x0), x1: Number(x1), y0: Number(y0), y1: Number(y1) }
                : null;
        const base = filterRows(rows, { provider, model, version: effectiveVersion, range: null });
        const inRange = filterRows(rows, { provider, model, version: effectiveVersion, range });
        const catRows = selectRows(inRange, { cat, region: null });
        const chartRows = selectRows(inRange, { cat, region });
        const timeRows = selectRows(base, { cat, region: null });

        if (url.startsWith('/api/cost/overview')) {
            const providers = [...new Set(rows.map((r) => r.provider))].sort();
            const models = [
                ...new Set(rows.filter((r) => provider === '' || r.provider === provider).map((r) => r.modelKey ?? '')),
            ]
                .filter((m) => m !== '')
                .sort();
            const versionStats =
                provider === '' && model === '' && range === null && (data.byVersion?.length ?? 0) > 0
                    ? data.byVersion
                    : aggregateByVersion(
                          filterRows(rows, { provider, model, range }),
                          data.currentVersion === undefined ? {} : { currentVersion: data.currentVersion },
                      );
            const currentVersion = data.currentVersion;
            const bugRows = rows.filter((r) => r.attr === 'self' && (currentVersion === undefined || r.appVersion === currentVersion));
            const historyBugRows =
                currentVersion === undefined
                    ? []
                    : rows.filter((r) => r.attr === 'self' && r.appVersion !== currentVersion);
            const typedGap = catRows.filter((r) => r.gapMin !== null && r.gapMin > 0);
            const attrCounts: Record<string, number> = {};
            for (const r of typedGap) attrCounts[r.attr] = (attrCounts[r.attr] ?? 0) + 1;
            // 压缩记录过滤（与 server cost-views.compactionsOf 同口径）
            const allComps = (data.byContext ?? []).filter(
                (s): s is NonNullable<typeof s> & { compaction: NonNullable<typeof s.compaction> } => s.compaction !== null,
            );
            let comps = allComps;
            if (range !== null) comps = comps.filter((s) => s.compaction.at >= range[0] && s.compaction.at <= range[1]);
            if (provider !== '' || model !== '' || effectiveVersion !== '') {
                const byBot = new Map<string, CostRow[]>();
                for (const r of rows) {
                    const key = `${r.chatId}\u0000${r.botId ?? ''}`;
                    const list = byBot.get(key);
                    if (list === undefined) byBot.set(key, [r]);
                    else list.push(r);
                }
                for (const list of byBot.values()) list.sort((a, b) => a.at - b.at);
                comps = comps.filter((seg) => {
                    const list = byBot.get(`${seg.chatId}\u0000${seg.botId}`);
                    if (list === undefined || list.length === 0) return false;
                    let anchor = list[list.length - 1]!;
                    for (const r of list) {
                        if (r.at >= seg.compaction.at) {
                            anchor = r;
                            break;
                        }
                    }
                    if (provider !== '' && anchor.provider !== provider) return false;
                    if (model !== '' && anchor.modelKey !== model) return false;
                    if (effectiveVersion !== '' && versionKeyOf(anchor.appVersion) !== effectiveVersion) return false;
                    return true;
                });
            }
            return {
                generatedAt: data.generatedAt,
                scope,
                chatId: scope === 'chat' ? chat : null,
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
                kpis: kpisOf(catRows, currentVersion === undefined ? {} : { currentVersion }),
                legendClasses: aggregateByClass(base).map((g) => g.cls),
                bug: {
                    count: bugRows.length,
                    wasted: bugRows.reduce((a, r) => a + (r.wasted ?? 0), 0),
                    historyCount: historyBugRows.length,
                    sample: bugRows
                        .slice()
                        .sort((a, b) => b.cost - a.cost)
                        .slice(0, 20)
                        .map(plainRequest),
                },
                timeBounds: timeRows.length > 0 ? [timeRows[0]!.at, timeRows[timeRows.length - 1]!.at] : null,
                timePoints: encodePoints(timeRows),
                scatterPoints: encodePoints(inRange),
                flow: aggregateFlowByClass(chartRows),
                composition: aggregateByClass(chartRows),
                gap: {
                    points: encodePoints(typedGap),
                    bins: gapBins(typedGap),
                    stats: aggregateByGap(catRows).filter((s) => s.n > 0),
                    causes: gapCausesOf(catRows),
                    attrCounts,
                    sameTurnCount: catRows.filter((r) => r.sameTurn).length,
                    noGap: catRows.filter((r) => r.gapMin === null).length,
                },
                compactions: [...comps].sort((a, b) => b.compaction.at - a.compaction.at),
                // #272 u8：未命中口径拆分 + 时间序列（与 cost-views.buildCostOverview 同口径）
                waste: aggregateByWaste(catRows),
                trend: {
                    daily: trendBucketsOf(timeRows, 'day'),
                    hourly: trendBucketsOf(timeRows, 'hour'),
                },
            };
        }
        if (url.startsWith('/api/cost/requests')) {
            const key = (q.get('sort') ?? 'cost') as CostRequestSortKey;
            const dir = q.get('dir') === 'asc' ? 'asc' : 'desc';
            const pageSize = Math.max(1, Number(q.get('pageSize') ?? 50));
            const sorted = sortCostRows(catRows, key, dir);
            const total = sorted.length;
            const pageCount = Math.max(1, Math.ceil(total / pageSize));
            const page = Math.max(0, Math.min(Number(q.get('page') ?? 0), pageCount - 1));
            const slice = sorted.slice(page * pageSize, (page + 1) * pageSize).map(plainRequest);
            return {
                total,
                page,
                pageSize,
                pageCount,
                block: encodeCompact(slice as unknown as Array<Record<string, unknown>>, REQUEST_COLUMNS),
            };
        }
        if (url.startsWith('/api/cost/request')) {
            const id = Number(q.get('id'));
            const row = rows.find((r) => r.id === id);
            if (row === undefined) return null;
            const turnRows = rows
                .filter((r) => r.chatId === row.chatId && r.turn === row.turn)
                .sort((a, b) => a.step - b.step || a.id - b.id)
                .map((r) => plainRequest(r) as CostRequest);
            return { row: plainRequest(row), turnRows };
        }
        // 兜底（不应走到）
        return { ...data, requests: scopedRequests };
    };

    return ((url: string) => {
        const body = handle(url);
        if (body === null) {
            return Promise.resolve({
                ok: false,
                status: 404,
                json: () => Promise.resolve({ error: 'not found' }),
            });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
    }) as unknown as typeof fetch;
}
