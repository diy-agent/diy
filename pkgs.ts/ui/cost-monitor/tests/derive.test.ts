// derive.test.ts —— 花费分析的纯口径（过滤 / 点选 / 流向聚合 / KPI / 格式化）。
import { describe, expect, it } from 'vitest';

import {
    GAP_BUCKET_ORDER,
    WASTE_BUCKET_ORDER,
    aggregateByAttr,
    aggregateByClass,
    aggregateByGap,
    aggregateByVersion,
    aggregateByWaste,
    aggregateFlow,
    defaultCacheTtlMsOf,
    ratiosOfWaste,
    trendBucketStart,
    trendBucketsOf,
    trendRatiosOf,
    wasteBucketOf,
    classHighlighted,
    durationMsWords,
    durationWords,
    enrichRows,
    filterRows,
    gapBucketOf,
    highlightAlpha,
    hitKindOf,
    isHighlighted,
    kpisOf,
    money,
    money3,
    pct,
    rangeLabel,
    selectRows,
    sqlFor,
    timeStr,
    usdTick,
    versionKeyOf,
    type CostRow,
} from '../src/derive';
import type { CostAnalysisData, CostRequest } from '../src/types';

const row = (over: Partial<CostRequest>): CostRequest => ({
    id: 1,
    chatId: 'c1',
    turn: 1,
    turnId: 't1',
    step: 0,
    kind: 'main',
    modelKey: 'a@prov/m1',
    account: 'a',
    provider: 'prov',
    model: 'prov/m1',
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0.1,
    durationMs: 1000,
    status: 'ok',
    finishReason: 'stop',
    at: 1000,
    hitRatio: 0,
    attr: 'self',
    cmpState: 'changed',
    diffText: '',
    gapMin: null,
    sameTurn: false,
    appended: null,
    prevLen: null,
    hitCost: 0.01,
    wasted: 0.09,
    ...over,
});

const dataOf = (requests: CostRequest[]): CostAnalysisData => ({
    generatedAt: 0,
    scope: 'chat',
    chatId: 'c1',
    chats: [
        { id: 'c1', name: '#1 花费调查' },
        { id: 'c2', name: 'demo 项目' },
    ],
    requests,
});

describe('derive 纯口径', () => {
    it('命中率三档 + 金额/百分比格式化', () => {
        expect(hitKindOf(0.8)).toBe('hit');
        expect(hitKindOf(0.5)).toBe('partial');
        expect(hitKindOf(0.29)).toBe('miss');
        expect(money(2)).toBe('$2.00');
        expect(money(0.0123)).toBe('$0.0123');
        expect(money3(0.0123)).toBe('$0.012');
        expect(pct(0.956)).toBe('96%');
        expect(pct(0.056)).toBe('5.6%');
        expect(timeStr(null)).toBe('—');
    });

    it('enrichRows：补房间名 / 短模型名 / hitKind，并按时间排序', () => {
        const rows = enrichRows(
            dataOf([
                row({ id: 2, at: 2000, chatId: 'c2', provider: 'p2', model: 'p2/deepseek/v4', hitRatio: 0.9 }),
                row({ id: 1, at: 1000, chatId: 'c1', model: 'prov/m1', hitRatio: 0.1 }),
            ]),
        );
        expect(rows.map((r) => r.id)).toEqual([1, 2]);
        expect(rows[0]?.chatName).toBe('#1 花费调查');
        expect(rows[1]?.chatName).toBe('demo 项目');
        expect(rows[1]?.modelShort).toBe('v4');
        expect(rows[0]?.hitKind).toBe('miss');
        expect(rows[1]?.hitKind).toBe('hit');
    });

    it('filterRows：供应商 / 模型 / 时间窗', () => {
        const rows = enrichRows(
            dataOf([
                row({ id: 1, at: 1000, provider: 'p1', modelKey: 'a@p1/m1' }),
                row({ id: 2, at: 2000, provider: 'p2', modelKey: 'a@p2/m2' }),
                row({ id: 3, at: 3000, provider: 'p1', modelKey: 'a@p1/m2' }),
            ]),
        );
        expect(filterRows(rows, { provider: 'p1', model: '', range: null }).map((r) => r.id)).toEqual([1, 3]);
        expect(filterRows(rows, { provider: '', model: 'a@p1/m2', range: null }).map((r) => r.id)).toEqual([3]);
        expect(filterRows(rows, { provider: '', model: '', range: [1500, 2500] }).map((r) => r.id)).toEqual([2]);
    });

    it('selectRows：点柱（attr/provider）与散点框选叠加', () => {
        const rows: CostRow[] = enrichRows(
            dataOf([
                row({ id: 1, attr: 'self', provider: 'p1', hitRatio: 0.1, cost: 0.5 }),
                row({ id: 2, attr: 'provider', provider: 'p1', hitRatio: 0.2, cost: 0.05 }),
                row({ id: 3, attr: 'self', provider: 'p2', hitRatio: 0.9, cost: 0.3 }),
            ]),
        );
        expect(selectRows(rows, { cat: { field: 'attr', value: 'self' }, region: null }).map((r) => r.id)).toEqual([1, 3]);
        expect(
            selectRows(rows, {
                cat: null,
                region: { x0: 0, x1: 0.25, y0: 0.01, y1: 0.1 },
            }).map((r) => r.id),
        ).toEqual([2]);
        expect(
            selectRows(rows, {
                cat: { field: 'attr', value: 'self' },
                region: { x0: 0, x1: 0.25, y0: 0.01, y1: 0.6 },
            }).map((r) => r.id),
        ).toEqual([1]);
    });

    it('aggregateFlow：供应商 → 归因的链接与两侧合计', () => {
        const rows = enrichRows(
            dataOf([
                row({ id: 1, provider: 'p1', attr: 'hit', cost: 1, wasted: 0 }),
                row({ id: 2, provider: 'p1', attr: 'self', cost: 2, wasted: 1.5 }),
                row({ id: 3, provider: 'p2', attr: 'self', cost: 0.5, wasted: 0.4 }),
            ]),
        );
        const flow = aggregateFlow(rows);
        expect(flow.providers).toEqual([
            { name: 'p1', cost: 3 },
            { name: 'p2', cost: 0.5 },
        ]);
        expect(flow.attrs).toEqual([
            { attr: 'hit', cost: 1 },
            { attr: 'self', cost: 2.5 },
        ]);
        expect(flow.links.find((l) => l.provider === 'p1' && l.attr === 'self')).toMatchObject({
            cost: 2,
            wasted: 1.5,
            n: 1,
        });
    });

    it('aggregateByAttr / kpisOf：按归因与未命中统计', () => {
        const rows = enrichRows(
            dataOf([
                row({ id: 1, attr: 'hit', hitRatio: 0.9, cost: 1, wasted: 0.01 }),
                row({ id: 2, attr: 'self', hitRatio: 0.1, cost: 2, wasted: 1.5 }),
                row({ id: 3, attr: 'provider', hitRatio: 0.2, cost: 0.5, wasted: 0.4 }),
            ]),
        );
        expect(aggregateByAttr(rows).map((g) => [g.attr, g.n])).toEqual([
            ['hit', 1],
            ['self', 1],
            ['provider', 1],
        ]);
        const k = kpisOf(rows);
        expect(k.n).toBe(3);
        expect(k.cost).toBeCloseTo(3.5);
        expect(k.wasted).toBeCloseTo(1.91);
        expect(k.missCount).toBe(2);
        expect(k.selfCount).toBe(1);
        expect(k.providerWasted).toBeCloseTo(0.4);
    });

    it('新能力分类：归因细分（known-reset 按语义拆）+ 按当前版本收敛 bug 统计', () => {
        const rows = enrichRows(
            dataOf([
                row({ id: 1, attr: 'known-reset', knownResetKind: 'compact', knownReset: 'compact · auto', cost: 1, wasted: 0.5 }),
                row({ id: 2, attr: 'known-reset', knownReset: 'strategy-changed · a → b', cost: 2, wasted: 1 }),
                row({ id: 3, attr: 'self', appVersion: 'v2', cost: 3, wasted: 2 }),
                row({ id: 4, attr: 'self', appVersion: 'v1', cost: 4, wasted: 3 }),
            ]),
        );
        expect(rows.map((r) => r.cls)).toEqual([
            'known-reset:compact',
            'known-reset:strategy-changed',
            'self',
            'self',
        ]);
        expect(aggregateByClass(rows).map((g) => [g.cls, g.n])).toEqual([
            ['known-reset:compact', 1],
            ['known-reset:strategy-changed', 1],
            ['self', 2],
        ]);
        const k = kpisOf(rows, { currentVersion: 'v2' });
        expect(k.selfCount).toBe(1);
        expect(k.selfWasted).toBe(2);
        expect(k.selfHistoryCount).toBe(1);
        expect(k.selfHistoryWasted).toBe(3);
        expect(k.knownResetCount).toBe(2);
        expect(k.knownResetWasted).toBe(1.5);
        expect(k.knownResetByKind.compact).toBe(1);
        expect(k.knownResetByKind['strategy-changed']).toBe(1);
        // class 过滤（点构成柱 → 按归因细筛）
        expect(
            selectRows(rows, { cat: { field: 'class', value: 'known-reset:compact' }, region: null }).map((r) => r.id),
        ).toEqual([1]);
    });

    it('版本维度：aggregateByVersion 分组/当前版本置顶/无请求的当前版本也占一行 + 版本过滤', () => {
        const rows = enrichRows(
            dataOf([
                row({ id: 1, at: 1000, attr: 'hit', cost: 1, wasted: 0, appVersion: 'v1' }),
                row({ id: 2, at: 2000, attr: 'self', cost: 2, wasted: 1.5, appVersion: 'v1' }),
                row({ id: 3, at: 3000, attr: 'provider', cost: 0.5, wasted: 0.4 }),
                row({ id: 4, at: 4000, attr: 'known-reset', knownResetKind: 'compact', cost: 3, wasted: 1, appVersion: 'v2' }),
            ]),
        );
        const withCurrent = aggregateByVersion(rows, { currentVersion: 'v2' });
        expect(withCurrent.map((v) => [v.version, v.requests])).toEqual([
            ['v2', 1],
            ['v1', 2],
            [null, 1],
        ]);
        const v1 = withCurrent[1]!;
        expect(v1.cost).toBeCloseTo(3);
        expect(v1.wasted).toBeCloseTo(1.5);
        expect(v1.attrs).toEqual({ hit: 1, 'known-reset': 0, self: 1, provider: 0, unknown: 0 });
        expect(v1.firstAt).toBe(1000);
        expect(v1.lastAt).toBe(2000);
        expect(withCurrent[2]!.attrs.provider).toBe(1);
        // 当前版本还没有请求：也占一行（0 次，排首位）
        const emptyCurrent = aggregateByVersion(rows, { currentVersion: 'v3' });
        expect(emptyCurrent.map((v) => [v.version, v.requests])).toEqual([
            ['v3', 0],
            ['v2', 1],
            ['v1', 2],
            [null, 1],
        ]);
        expect(emptyCurrent[0]!.firstAt).toBeNull();
        expect(emptyCurrent[0]!.attrs).toEqual({ hit: 0, 'known-reset': 0, self: 0, provider: 0, unknown: 0 });
        // 版本过滤：v1 / 未记录版本（__none）
        expect(
            filterRows(rows, { provider: '', model: '', range: null, version: 'v1' }).map((r) => r.id),
        ).toEqual([1, 2]);
        expect(
            filterRows(rows, { provider: '', model: '', range: null, version: versionKeyOf(undefined) }).map(
                (r) => r.id,
            ),
        ).toEqual([3]);
        // version 不吃掉的调用方：不传仍全部
        expect(filterRows(rows, { provider: '', model: '', range: null })).toHaveLength(4);
    });

    it('durations / 金额刻度：通用中文词，不出现 m/h/s 简写', () => {
        expect(durationWords(0.75)).toBe('45 秒');
        expect(durationWords(0.25)).toBe('15 秒');
        expect(durationWords(20)).toBe('20 分钟');
        expect(durationWords(1.5)).toBe('1.5 分钟');
        expect(durationWords(90)).toBe('1.5 小时');
        expect(durationWords(120)).toBe('2 小时');
        expect(durationWords(2880)).toBe('2 天');
        expect(durationWords(Number.NaN)).toBe('—');
        // 毫秒入参走 durationMsWords（2026-12-24 生产 review：耗时列把 durationMs 当分钟 → 50ms 显示 50 分钟）
        expect(durationMsWords(50)).toBe('50 毫秒');
        expect(durationMsWords(16.6)).toBe('16.6 毫秒');
        expect(durationMsWords(21000)).toBe('21 秒');
        expect(durationMsWords(300_000)).toBe('5 分钟');
        expect(durationMsWords(Number.NaN)).toBe('—');
        expect(usdTick(0.02)).toBe('$0.02');
        expect(usdTick(0.2)).toBe('$0.2');
        expect(usdTick(2)).toBe('$2');
        expect(usdTick(12.5)).toBe('$12.5');
        for (const v of [0.001, 0.005, 0.02, 0.2, 2, 40]) {
            expect(usdTick(v)).not.toMatch(/[mμu]$/);
        }
    });

    it('冷却时间：gapBucketOf 边界（5/15/60 分钟、同轮、无上条）', () => {
        expect(gapBucketOf({ gapMin: 12, sameTurn: true })).toBe('same-turn');
        expect(gapBucketOf({ gapMin: null, sameTurn: false })).toBe('unknown');
        expect(gapBucketOf({ gapMin: 4.9, sameTurn: false })).toBe('under5');
        expect(gapBucketOf({ gapMin: 5, sameTurn: false })).toBe('under15');
        expect(gapBucketOf({ gapMin: 14.9, sameTurn: false })).toBe('under15');
        expect(gapBucketOf({ gapMin: 15, sameTurn: false })).toBe('under60');
        expect(gapBucketOf({ gapMin: 59.9, sameTurn: false })).toBe('under60');
        expect(gapBucketOf({ gapMin: 60, sameTurn: false })).toBe('over60');
    });

    it('冷却时间聚合：命中率/多付/服务商侧/self/平均间隔，固定六档顺序', () => {
        const rows = enrichRows(
            dataOf([
                row({
                    id: 1,
                    hitRatio: 0.9,
                    cacheReadTokens: 900,
                    inputTokens: 1000,
                    sameTurn: false,
                    gapMin: 2,
                    attr: 'hit',
                    wasted: 0,
                }),
                row({
                    id: 2,
                    hitRatio: 0.1,
                    cacheReadTokens: 100,
                    inputTokens: 1000,
                    sameTurn: false,
                    gapMin: 30,
                    attr: 'provider',
                    cost: 0.6,
                    wasted: 0.5,
                }),
                row({
                    id: 3,
                    hitRatio: 0.9,
                    cacheReadTokens: 900,
                    inputTokens: 1000,
                    sameTurn: true,
                    gapMin: 0.2,
                    attr: 'hit',
                    wasted: 0,
                }),
                row({
                    id: 4,
                    hitRatio: 0.2,
                    cacheReadTokens: 200,
                    inputTokens: 1000,
                    sameTurn: false,
                    gapMin: null,
                    attr: 'self',
                    cost: 0.4,
                    wasted: 0.3,
                }),
                row({
                    id: 5,
                    hitRatio: 0.2,
                    cacheReadTokens: 200,
                    inputTokens: 1000,
                    sameTurn: false,
                    gapMin: 10,
                    attr: 'known-reset',
                    knownResetKind: 'compact',
                    cost: 0.2,
                    wasted: 0.1,
                }),
            ]),
        );
        const stats = aggregateByGap(rows);
        expect(stats.map((s) => s.bucket)).toEqual([...GAP_BUCKET_ORDER]);
        const by = (b: string) => stats.find((s) => s.bucket === b)!;
        expect(by('under5').n).toBe(1);
        expect(by('under5').hitRate).toBeCloseTo(0.9);
        expect(by('under5').avgGapMin).toBe(2);
        expect(by('under15').n).toBe(1);
        expect(by('under15').knownResetN).toBe(1);
        expect(by('under15').avgGapMin).toBe(10);
        expect(by('under60').n).toBe(1);
        expect(by('under60').providerN).toBe(1);
        expect(by('under60').wasted).toBeCloseTo(0.5);
        expect(by('same-turn').n).toBe(1);
        expect(by('same-turn').avgGapMin).toBeNull();
        expect(by('unknown').n).toBe(1);
        expect(by('unknown').selfN).toBe(1);
        expect(by('unknown').avgGapMin).toBeNull();
    });

    it('高亮：分类命中判断 + 不透明度（其余不归零，仍画出来）', () => {
        const rowHit = { attr: 'hit' as const, cls: 'hit' as const };
        const rowReset = { attr: 'known-reset' as const, cls: 'known-reset:compact' as const };
        const rowProv = { attr: 'provider' as const, cls: 'provider' as const };
        expect(isHighlighted(rowProv, null)).toBe(true);
        expect(isHighlighted(rowProv, { field: 'attr', value: 'provider' })).toBe(true);
        expect(isHighlighted(rowHit, { field: 'attr', value: 'provider' })).toBe(false);
        expect(isHighlighted(rowReset, { field: 'class', value: 'known-reset:compact' })).toBe(true);
        expect(isHighlighted(rowHit, { field: 'class', value: 'known-reset:compact' })).toBe(false);

        // class 级：known-reset 的六个细分都算命中
        expect(classHighlighted('known-reset:compact', { field: 'attr', value: 'known-reset' })).toBe(true);
        expect(classHighlighted('known-reset:help-changed', { field: 'attr', value: 'known-reset' })).toBe(true);
        expect(classHighlighted('provider', { field: 'attr', value: 'known-reset' })).toBe(false);
        expect(classHighlighted('provider', { field: 'class', value: 'provider' })).toBe(true);
        expect(classHighlighted('hit', null)).toBe(true);

        expect(highlightAlpha(true, null, 0.72)).toBe(0.72);
        expect(highlightAlpha(true, { field: 'attr', value: 'provider' }, 0.72)).toBe(0.72);
        expect(highlightAlpha(false, { field: 'attr', value: 'provider' }, 0.72)).toBeCloseTo(0.108);
        expect(highlightAlpha(false, { field: 'attr', value: 'provider' }, 0.72)).toBeGreaterThan(0);
    });

    it('rangeLabel / sqlFor：空段与明细查询串', () => {
        expect(rangeLabel(null)).toBe('全段（默认）');
        expect(rangeLabel([0, 3_600_000])).toContain('1 小时');
        expect(rangeLabel([0, 3_600_000])).not.toContain('1.0h');
        const sql = sqlFor(enrichRows(dataOf([row({ id: 7, chatId: 'c1', turnId: 't9' })]))[0] as CostRow);
        expect(sql).toContain('where id = 7;');
        expect(sql).toContain("chat_id = 'c1' and turn_id = 't9'");
    });
});

describe('未命中口径拆分 + 时间序列（#272 u8）', () => {
    it('wasteBucketOf：五桶互斥（self / 压缩 / 其它换段 / 过期 / 正常）', () => {
        const base = { provider: 'prov', sameTurn: false, knownResetKind: null, knownReset: null };
        expect(wasteBucketOf({ ...base, attr: 'self', hitKind: 'miss', gapMin: 999 })).toBe('self');
        expect(wasteBucketOf({ ...base, attr: 'known-reset', knownResetKind: 'compact', hitKind: 'miss', gapMin: 1 })).toBe(
            'compact',
        );
        expect(
            wasteBucketOf({ ...base, attr: 'known-reset', knownResetKind: 'help-changed', hitKind: 'miss', gapMin: 1 }),
        ).toBe('other-reset');
        // 服务器缓存过期：非命中 + 跨轮 + 间隔 ≥ TTL（默认 5 分钟）
        expect(wasteBucketOf({ ...base, attr: 'provider', hitKind: 'miss', gapMin: 5 })).toBe('expired');
        expect(wasteBucketOf({ ...base, attr: 'unknown', hitKind: 'miss', gapMin: 30 })).toBe('expired');
        // 不够 TTL / 同轮内 / 命中行剩下的少量未命中 → 正常未命中
        expect(wasteBucketOf({ ...base, attr: 'provider', hitKind: 'miss', gapMin: 4.9 })).toBe('fresh');
        expect(wasteBucketOf({ ...base, attr: 'provider', hitKind: 'miss', gapMin: 60, sameTurn: true })).toBe('fresh');
        expect(wasteBucketOf({ ...base, attr: 'provider', hitKind: 'hit', gapMin: 60 })).toBe('fresh');
        expect(wasteBucketOf({ ...base, attr: 'unknown', hitKind: 'miss', gapMin: null })).toBe('fresh');
        // 声明的 TTL（opencode-go 40m）而不是默认 5m
        const go = { ...base, provider: 'opencode-go', attr: 'provider', hitKind: 'miss' } as const;
        expect(wasteBucketOf({ ...go, gapMin: 20 })).toBe('fresh');
        expect(wasteBucketOf({ ...go, gapMin: 40 })).toBe('expired');
        expect(defaultCacheTtlMsOf('opencode-go')).toBe(40 * 60_000);
        expect(defaultCacheTtlMsOf('prov')).toBe(5 * 60_000);
    });

    it('aggregateByWaste / ratiosOfWaste：五桶金额之和 = kpis.wasted，比例口径正确', () => {
        const rows = enrichRows(
            dataOf([
                // fresh（同轮内命中）
                row({ id: 1, hitRatio: 0.9, cacheReadTokens: 900, inputTokens: 1000, sameTurn: true, gapMin: 0.2, attr: 'hit', cost: 0.1, wasted: 0.01 }),
                // expired（跨轮 30 分钟，非命中）
                row({ id: 2, hitRatio: 0.1, cacheReadTokens: 100, inputTokens: 1000, sameTurn: false, gapMin: 30, attr: 'provider', cost: 0.6, wasted: 0.5 }),
                // compact
                row({ id: 3, hitRatio: 0.2, cacheReadTokens: 200, inputTokens: 1000, sameTurn: false, gapMin: 1, attr: 'known-reset', knownResetKind: 'compact', cost: 0.2, wasted: 0.15 }),
                // self
                row({ id: 4, hitRatio: 0.2, cacheReadTokens: 200, inputTokens: 1000, sameTurn: false, gapMin: 1, attr: 'self', cost: 0.4, wasted: 0.34 }),
                // other-reset
                row({ id: 5, hitRatio: 0.2, cacheReadTokens: 200, inputTokens: 1000, sameTurn: false, gapMin: 1, attr: 'known-reset', knownResetKind: 'model-changed', cost: 0.1, wasted: 0.08 }),
            ]),
        );
        const stats = aggregateByWaste(rows);
        expect(stats.map((s) => s.bucket)).toEqual([...WASTE_BUCKET_ORDER]);
        const by = (b: string) => stats.find((s) => s.bucket === b)!;
        expect(by('fresh').wasted).toBeCloseTo(0.01);
        expect(by('expired').wasted).toBeCloseTo(0.5);
        expect(by('compact').wasted).toBeCloseTo(0.15);
        expect(by('self').wasted).toBeCloseTo(0.34);
        expect(by('other-reset').wasted).toBeCloseTo(0.08);
        // 全部行恰好进一个桶，金额之和 = kpis.wasted
        expect(stats.reduce((s, g) => s + g.n, 0)).toBe(rows.length);
        expect(stats.reduce((s, g) => s + g.wasted, 0)).toBeCloseTo(kpisOf(rows).wasted);
        // 未命中 input = inputTokens − cacheReadTokens；占比
        expect(by('expired').missTokens).toBe(900);
        expect(by('expired').missRatio).toBeCloseTo(0.9);
        expect(by('fresh').hitRatio).toBeCloseTo(0.9);
        expect(by('expired').wastedShare).toBeCloseTo(0.5 / 1.08);

        const r = ratiosOfWaste(stats);
        expect(r.hitRatio).toBeCloseTo((900 + 100 + 200 + 200 + 200) / 5000);
        expect(r.missRatio).toBeCloseTo(1 - r.hitRatio);
        expect(r.expiredRatio).toBeCloseTo(0.5 / 1.08);
        expect(r.compactRatio).toBeCloseTo(0.15 / 1.08);
        expect(r.freshRatio).toBeCloseTo(0.01 / 1.08);
        expect(r.selfRatio).toBeCloseTo(0.34 / 1.08);
    });

    it('trendBucketsOf：按日 / 按小时聚合，桶内金额 / 比例与拆分一致', () => {
        const t0 = new Date(2026, 0, 1, 10, 15).getTime();
        const t1 = new Date(2026, 0, 1, 10, 40).getTime();
        const t2 = new Date(2026, 0, 1, 11, 5).getTime();
        const t3 = new Date(2026, 0, 2, 9, 0).getTime();
        const rows = enrichRows(
            dataOf([
                row({ id: 1, at: t0, hitRatio: 0.9, cacheReadTokens: 900, inputTokens: 1000, sameTurn: true, gapMin: 0.2, attr: 'hit', cost: 0.1, wasted: 0.01 }),
                row({ id: 2, at: t1, hitRatio: 0.1, cacheReadTokens: 100, inputTokens: 1000, sameTurn: false, gapMin: 30, attr: 'provider', cost: 0.6, wasted: 0.5 }),
                row({ id: 3, at: t2, hitRatio: 0.2, cacheReadTokens: 200, inputTokens: 1000, sameTurn: false, gapMin: 1, attr: 'known-reset', knownResetKind: 'compact', cost: 0.2, wasted: 0.15 }),
                row({ id: 4, at: t3, hitRatio: 0.95, cacheReadTokens: 950, inputTokens: 1000, sameTurn: true, gapMin: 0.5, attr: 'hit', cost: 0.05, wasted: 0.002 }),
            ]),
        );
        expect(trendBucketStart(t0, 'day')).toBe(new Date(2026, 0, 1).getTime());
        expect(trendBucketStart(t0, 'hour')).toBe(new Date(2026, 0, 1, 10).getTime());

        const daily = trendBucketsOf(rows, 'day');
        expect(daily).toHaveLength(2);
        expect(daily[0]).toMatchObject({
            t: new Date(2026, 0, 1).getTime(),
            n: 3,
            freshWasted: 0.01,
            expiredWasted: 0.5,
            compactWasted: 0.15,
            otherResetWasted: 0,
            selfWasted: 0,
            inputTokens: 3000,
            cacheReadTokens: 1200,
        });
        expect(daily[0]!.cost).toBeCloseTo(0.9);
        expect(daily[0]!.wasted).toBeCloseTo(0.66);
        expect(daily[0]!.hitCost).toBeCloseTo(0.24);
        expect(daily[1]!.n).toBe(1);
        expect(daily[1]!.t).toBe(new Date(2026, 0, 2).getTime());

        const hourly = trendBucketsOf(rows, 'hour');
        expect(hourly.map((b) => b.t)).toEqual([
            new Date(2026, 0, 1, 10).getTime(),
            new Date(2026, 0, 1, 11).getTime(),
            new Date(2026, 0, 2, 9).getTime(),
        ]);
        expect(hourly[0]!.n).toBe(2);

        const r = trendRatiosOf(daily[0]!);
        expect(r.hitRatio).toBeCloseTo(1200 / 3000);
        expect(r.missRatio).toBeCloseTo(1 - 1200 / 3000);
        expect(r.expiredRatio).toBeCloseTo(0.5 / 0.66);
        expect(r.compactRatio).toBeCloseTo(0.15 / 0.66);
    });
});
