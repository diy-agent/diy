// cost-views.test.ts —— 服务端花费视图（/api/cost/overview、/api/cost/requests、/api/cost/request 的构建函数）。
// 钉：服务端过滤/分页/排序口径、列式紧凑块、version 解析、详情同一轮、降采样上限。

import { describe, expect, it } from 'vitest';

import { decodeRequestBlock, REQUEST_COLUMNS } from '@diy-agent/cost-monitor/derive';
import type { CostAnalysisData, CostRequest } from '@diy-agent/cost-monitor';

import {
    buildCostOverview,
    buildCostRequestDetail,
    buildCostRequestsPage,
    parseCostViewParams,
} from '../server/cost-views';

function req(over: Partial<CostRequest> & { id: number; at: number }): CostRequest {
    return {
        chatId: 'c1',
        botId: 'b1',
        turn: over.id,
        turnId: `t${String(over.id)}`,
        step: 0,
        kind: 'main',
        modelKey: 'a@p1/m1',
        account: 'a',
        provider: 'p1',
        model: 'p1/m1',
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadTokens: 900,
        cacheWriteTokens: 0,
        cost: 0.01,
        durationMs: 100,
        status: 'ok',
        finishReason: 'stop',
        appVersion: 'v2',
        hitRatio: 0.9,
        attr: 'hit',
        cmpState: 'hit',
        diffText: '',
        gapMin: 1,
        sameTurn: false,
        appended: null,
        prevLen: null,
        hitCost: 0.001,
        wasted: 0,
        ...over,
    };
}

const DATA: CostAnalysisData = {
    generatedAt: 123,
    scope: 'chat',
    chatId: 'c1',
    chats: [{ id: 'c1', name: '会话甲' }],
    currentVersion: 'v2',
    currentCommit: 'abc1234',
    requests: [
        req({ id: 1, at: 1000, appVersion: 'v1', cost: 0.5, attr: 'self', hitRatio: 0, wasted: 0.4 }),
        req({ id: 2, at: 2000, step: 1, hitRatio: 0.95 }),
        req({ id: 3, at: 3000, provider: 'p2', modelKey: 'a@p2/m2', model: 'p2/m2', cost: 0.05 }),
        req({ id: 4, at: 4000, appVersion: 'v1', cost: 0.02, hitRatio: 0.5, attr: 'provider', wasted: 0.01 }),
    ],
    byVersion: [],
    byContext: [],
    backtest: undefined,
};

describe('cost-views：服务端过滤 / 聚合 / 分页', () => {
    it('overview：过滤条件全在服务端生效（provider / version / 时间窗）', () => {
        const all = buildCostOverview(DATA, {});
        expect(all.allCount).toBe(4);
        // 默认不传 version → 不过滤版本（客户端传 __current 才收窄）
        expect(all.filteredCount).toBe(4);

        const p2 = buildCostOverview(DATA, { provider: 'p2' });
        expect(p2.allCount).toBe(4);
        expect(p2.filteredCount).toBe(1);
        expect(p2.kpis.cost).toBeCloseTo(0.05);

        const v2 = buildCostOverview(DATA, { version: '__current' });
        expect(v2.effectiveVersion).toBe('v2');
        expect(v2.filteredCount).toBe(2); // id 2,3

        const ranged = buildCostOverview(DATA, { from: 1500, to: 3500 });
        expect(ranged.filteredCount).toBe(2); // id 2,3
        expect(ranged.timeBounds).toEqual([1000, 4000]); // 时序图保留完整时间轴（不受时间窗裁）
    });

    it('overview：__current 在当前版本无请求时回落全部；未知版本参数生效为空结果', () => {
        const noCurrent = buildCostOverview({ ...DATA, currentVersion: 'v9' }, { version: '__current' });
        expect(noCurrent.effectiveVersion).toBe('');
        expect(noCurrent.filteredCount).toBe(4);
        const missing = buildCostOverview(DATA, { version: 'v-none' });
        expect(missing.filteredCount).toBe(0);
    });

    it('overview：cat / region 过滤与冷却聚合、bug 告警口径', () => {
        const cat = buildCostOverview(DATA, { cat: { field: 'attr', value: 'self' } });
        expect(cat.filteredCount).toBe(1);
        const region = buildCostOverview(DATA, { region: { x0: 0, x1: 0.1, y0: 0.4, y1: 0.6 } });
        // region 只作用于图表内容（流向/构成/冷却归因），不影响 KPI/明细口径 catRows
        expect(region.filteredCount).toBe(4);
        expect(region.composition.reduce((a, g) => a + g.n, 0)).toBe(1);
        const bug = buildCostOverview(DATA, {});
        expect(bug.bug.count).toBe(0); // self 是 v1（旧版本）→ 只报当前版本，不告警
        expect(bug.bug.historyCount).toBe(1);
        expect(bug.gap.stats.find((s) => s.bucket === 'same-turn')).toBeUndefined();
        expect(bug.gap.stats.reduce((a, s) => a + s.n, 0)).toBe(4);
    });

    it('requests：服务端排序 + 分页 + 列式紧凑块（可解码回 CostRequest）', () => {
        const page0 = buildCostRequestsPage(DATA, {}, { key: 'cost', dir: 'desc' }, 0, 2);
        expect(page0.total).toBe(4);
        expect(page0.pageCount).toBe(2);
        expect(page0.page).toBe(0);
        // 列式：cols + 每列数组（不是每行一份 key）
        expect(page0.block.cols).toEqual([...REQUEST_COLUMNS]);
        expect(page0.block.data[0]).toHaveLength(2);
        const rows0 = decodeRequestBlock(page0.block, DATA.chats);
        expect(rows0.map((r) => r.id)).toEqual([1, 3]); // 按 cost 降序：0.5, 0.05
        expect(rows0[0]?.chatName).toBe('会话甲');

        const page1 = buildCostRequestsPage(DATA, {}, { key: 'cost', dir: 'desc' }, 1, 2);
        expect(page1.page).toBe(1);
        expect(decodeRequestBlock(page1.block, DATA.chats).map((r) => r.id)).toEqual([4, 2]);
        // 越界页夹回最后一页
        expect(buildCostRequestsPage(DATA, {}, { key: 'cost', dir: 'desc' }, 99, 2).page).toBe(1);
    });

    it('requests：过滤 + 排序（at 升序 / attr）', () => {
        const onlyV2 = buildCostRequestsPage(DATA, { version: '__current' }, { key: 'at', dir: 'asc' }, 0, 50);
        expect(onlyV2.total).toBe(2);
        const ids = decodeRequestBlock(onlyV2.block, DATA.chats).map((r) => r.id);
        expect(ids).toEqual([2, 3]);
        const byAttr = buildCostRequestsPage(DATA, {}, { key: 'attr', dir: 'asc' }, 0, 50);
        const attrs = decodeRequestBlock(byAttr.block, DATA.chats).map((r) => r.attr);
        // ATTR_ORDER: hit < known-reset < self < provider < unknown
        expect(attrs).toEqual(['hit', 'hit', 'self', 'provider']);
    });

    it('request：单条 + 同一轮各 step', () => {
        const detail = buildCostRequestDetail(DATA, 2);
        expect(detail?.row.id).toBe(2);
        expect(detail?.turnRows.map((r) => r.step)).toEqual([1]); // 当前 fixture 里 turn=2 只有这一条
        expect(buildCostRequestDetail(DATA, 999)).toBeNull();
    });

    it('overview：未命中口径拆分 + 时间序列（日 / 时）+ TTL 阈值注入（#272 u8）', () => {
        const o = buildCostOverview(DATA, {});
        const waste = o.waste ?? [];
        expect(waste.map((w) => w.bucket)).toEqual(['fresh', 'expired', 'compact', 'other-reset', 'self']);
        expect(waste.reduce((s, w) => s + w.n, 0)).toBe(4);
        expect(waste.reduce((s, w) => s + w.wasted, 0)).toBeCloseTo(o.kpis.wasted);
        // id1 = self；其余（gap 1 分钟 < 5m TTL）落 fresh
        expect(waste.find((w) => w.bucket === 'self')?.wasted).toBeCloseTo(0.4);
        expect(waste.find((w) => w.bucket === 'fresh')?.n).toBe(3);
        expect(waste.find((w) => w.bucket === 'expired')?.n).toBe(0);

        // 注入更短 TTL：id4（provider + 部分命中 + gap 1 分钟）→ expired
        const short = buildCostOverview(DATA, {}, { ttlMsOf: () => 30_000 });
        expect(short.waste?.find((w) => w.bucket === 'expired')?.wasted).toBeCloseTo(0.01);

        // 时间序列：四行同在 1970-01-01 00:00 UTC，按日 / 按小时各 1 桶
        const trend = o.trend;
        expect(trend?.daily).toHaveLength(1);
        expect(trend?.hourly).toHaveLength(1);
        expect(trend?.daily[0]?.n).toBe(4);
        expect(trend?.daily[0]?.wasted).toBeCloseTo(o.kpis.wasted);
        expect(trend?.daily[0]?.selfWasted).toBeCloseTo(0.4);
        // 时间窗不裁剪趋势（与①时序图同口径：timeRows）
        const ranged = buildCostOverview(DATA, { from: 1500, to: 3500 });
        expect(ranged.filteredCount).toBe(2);
        expect(ranged.trend?.daily[0]?.n).toBe(4);
        expect(ranged.waste?.reduce((s, w) => s + w.n, 0)).toBe(2);
    });

    it('parseCostViewParams：查询串解析（空串不传、非法 cat 忽略）', () => {
        const q = new URLSearchParams('provider=p1&version=__current&from=10&to=20&catField=attr&catValue=self');
        const p = parseCostViewParams((k) => q.get(k));
        expect(p).toEqual({
            provider: 'p1',
            version: '__current',
            from: 10,
            to: 20,
            cat: { field: 'attr', value: 'self' },
        });
        const bad = parseCostViewParams((k) => new URLSearchParams('catField=wtf&catValue=x').get(k));
        expect(bad.cat).toBeUndefined();
        expect(bad.provider).toBeUndefined();
    });
});
