// cache-ttl.test.ts —— 动态缓存 TTL 估算（生存分析 / 条件失败率滚动窗口；替代固定 TTL 表）。
// 钉：条件失败率分桶 + 贝叶斯平滑 + isotonic 单调 + 交叉阈值 T = min{t : f(t) ≥ p*}；
//     known-reset / unexpected / 压缩干预区间 剔除（删失）；小样本回落配置兜底（默认 24h）；provider 分组。

import { describe, expect, it } from 'vitest';

import {
    cacheTtlFor,
    cacheTtlSourceOf,
    estimateCacheTtl,
    isotonicNonDecreasing,
    CACHE_TTL_FAIL_HIT_RATIO,
    type CacheTtlCompactionRow,
    type CacheTtlRequestRow,
} from '../server/cache-ttl';

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = 1_800_000_000_000;
const DAY = 24 * HOUR;
const NOW = T0 + 10 * DAY; // 窗口内（30d）

function chain(
    opts: {
        chatId?: string;
        botId?: string;
        modelKey?: string | null;
        startAt?: number;
    } = {},
): { rows: CacheTtlRequestRow[]; push: (gapMs: number, fail: boolean, extra?: Partial<CacheTtlRequestRow>) => void } {
    const chatId = opts.chatId ?? 'c1';
    const botId = opts.botId ?? 'b1';
    const modelKey = opts.modelKey === undefined ? 'a@opencode-go/m1' : opts.modelKey;
    let at = opts.startAt ?? T0 + 2 * 24 * HOUR; // 在 NOW 前 38 天 → 大致仍在窗口内；下面 push 的 at 递增
    const rows: CacheTtlRequestRow[] = [];
    let id = 0;
    // 第一条（基线）
    rows.push({ chatId, botId, modelKey, at, inputTokens: 1000, cacheReadTokens: 900, id: id++ });
    const push = (gapMs: number, fail: boolean, extra: Partial<CacheTtlRequestRow> = {}): void => {
        at += gapMs;
        rows.push({
            chatId,
            botId,
            modelKey,
            at,
            inputTokens: 1000,
            cacheReadTokens: fail ? 0 : 900,
            id: id++,
            ...extra,
        });
    };
    return { rows, push };
}

describe('isotonicNonDecreasing（PAVA）', () => {
    it('把违反单调的序列压成非降（加权保均值）', () => {
        const out = isotonicNonDecreasing([0.5, 0.1, 0.4], [1, 1, 1]);
        expect(out[0]).toBeCloseTo(out[1], 6); // 前两个 pooled
        expect(out[1]).toBeLessThanOrEqual(out[2]!);
        expect(out[0]!).toBeCloseTo(0.3, 6);
        expect(out[2]!).toBeCloseTo(0.4, 6);
    });
    it('已经单调的保持不变', () => {
        expect(isotonicNonDecreasing([0.01, 0.1, 0.5], [10, 10, 10])).toEqual([0.01, 0.1, 0.5]);
    });
});

describe('estimateCacheTtl：条件失败率 → 阈值 T', () => {
    it('10m 内全命中、60m 处开始失败 → 交叉阈值 T ≈ 60m（不是固定表）', () => {
        const { rows, push } = chain();
        for (let i = 0; i < 120; i += 1) push(10 * MIN, false);
        for (let i = 0; i < 60; i += 1) push(60 * MIN, true);
        const est = estimateCacheTtl(rows, [], { now: NOW });
        const st = est.details['opencode-go']!;
        expect(st.estimated).toBe(true);
        expect(st.observations).toBeGreaterThanOrEqual(100);
        expect(st.ttlMs).toBe(60 * MIN);
        expect(cacheTtlFor(est, 'opencode-go')).toBe(60 * MIN);
    });

    it('早段偶发 1 次失败（小样本桶）不会把 T 拉到 5–10m：先验平滑 + 单调约束', () => {
        const { rows, push } = chain();
        push(5 * MIN, true); // 1 次失败 / 1 样本：平滑后仍 < 10%
        for (let i = 0; i < 120; i += 1) push(10 * MIN, false);
        for (let i = 0; i < 60; i += 1) push(60 * MIN, true);
        const est = estimateCacheTtl(rows, [], { now: NOW });
        expect(est.details['opencode-go']!.ttlMs).toBe(60 * MIN);
    });

    it('known-reset / unexpected 的 miss 不计入 TTL 失效（剔除）；全是这类 miss → 无交叉回落 24h 兜底', () => {
        const { rows, push } = chain();
        for (let i = 0; i < 120; i += 1) push(10 * MIN, false);
        for (let i = 0; i < 40; i += 1) push(2 * HOUR, true, { prefixVerdictKind: 'known-reset' });
        for (let i = 0; i < 20; i += 1) push(2 * HOUR, true, { prefixVerdictKind: 'unexpected' });
        const est = estimateCacheTtl(rows, [], { now: NOW });
        const st = est.details['opencode-go']!;
        expect(st.estimated).toBe(false);
        expect(st.ttlMs).toBe(24 * HOUR); // 配置兜底默认 24h（不再用固定表 40m）
    });

    it('压缩干预区间（(prev.at, cur.at] 内有 compaction）→ 该观察删失，不当 fail', () => {
        const { rows, push } = chain();
        for (let i = 0; i < 120; i += 1) push(10 * MIN, false);
        const compactions: CacheTtlCompactionRow[] = [];
        for (let i = 0; i < 40; i += 1) {
            const prevAt = rows[rows.length - 1]!.at;
            push(2 * HOUR, true);
            const curAt = rows[rows.length - 1]!.at;
            compactions.push({ chatId: 'c1', botId: 'b1', at: prevAt + 30 * MIN });
            if (curAt <= prevAt) throw new Error('bad fixture');
        }
        const est = estimateCacheTtl(rows, compactions, { now: NOW });
        expect(est.details['opencode-go']!.estimated).toBe(false);
        expect(est.details['opencode-go']!.ttlMs).toBe(24 * HOUR);
    });

    it('provider 分组：小样本 provider 回落 24h 兜底；样本够的 provider 各自估 T', () => {
        const a = chain({ modelKey: 'a@prov-a/m1' });
        for (let i = 0; i < 150; i += 1) a.push(10 * MIN, false);
        for (let i = 0; i < 50; i += 1) a.push(60 * MIN, true);
        const b = chain({ chatId: 'c2', botId: 'b2', modelKey: 'a@prov-b/m2' });
        for (let i = 0; i < 20; i += 1) b.push(10 * MIN, true);
        const est = estimateCacheTtl([...a.rows, ...b.rows], [], { now: NOW });
        expect(est.byProvider['prov-a']).toBe(60 * MIN);
        expect(est.details['prov-a']!.estimated).toBe(true);
        expect(est.byProvider['prov-b']).toBe(24 * HOUR); // 样本 <100 → 配置兜底默认 24h
        expect(est.details['prov-b']!.estimated).toBe(false);
    });

    it('窗口外的老数据不参与；未知 provider 回落 24h；可传 fallbackMs 覆盖兜底', () => {
        const old = chain({ startAt: NOW - 90 * DAY });
        for (let i = 0; i < 150; i += 1) old.push(10 * MIN, false);
        for (let i = 0; i < 50; i += 1) old.push(60 * MIN, true);
        const est = estimateCacheTtl(old.rows, [], { now: NOW });
        expect(est.details['opencode-go']?.estimated ?? false).toBe(false);
        expect(cacheTtlFor(est, 'unknown-provider')).toBe(24 * HOUR);
        expect(cacheTtlFor(est, '')).toBe(24 * HOUR);
        expect(cacheTtlFor(undefined, 'opencode-go')).toBe(24 * HOUR);
        expect(cacheTtlFor(undefined, 'opencode-go', 2 * HOUR)).toBe(2 * HOUR);
        expect(cacheTtlSourceOf(est, 'unknown-provider')).toBe('fallback');
        expect(cacheTtlSourceOf(est, 'opencode-go')).toBe('fallback');
    });

    it('estimateCacheTtl 的 fallbackMs 覆盖小样本 / 无交叉的兜底', () => {
        const { rows, push } = chain();
        for (let i = 0; i < 10; i += 1) push(10 * MIN, false);
        const est = estimateCacheTtl(rows, [], { now: NOW, minObservations: 100, fallbackMs: 6 * HOUR });
        expect(est.details['opencode-go']!.ttlMs).toBe(6 * HOUR);
        expect(est.details['opencode-go']!.estimated).toBe(false);
    });

    it('fail 判据 = cache_read / input < 0.5（边界 0.5 算命中）', () => {
        const chain2 = chain();
        for (let i = 0; i < 10; i += 1) chain2.push(10 * MIN, false);
        // 刚好 0.5 → 不算 fail
        const at = chain2.rows[chain2.rows.length - 1]!.at + 60 * MIN;
        chain2.rows.push({
            chatId: 'c1',
            botId: 'b1',
            modelKey: 'a@opencode-go/m1',
            at,
            inputTokens: 1000,
            cacheReadTokens: 500,
            id: 999,
        });
        expect(CACHE_TTL_FAIL_HIT_RATIO).toBe(0.5);
        const est = estimateCacheTtl(chain2.rows, [], { now: NOW, minObservations: 1 });
        // 全部命中 → 无交叉 → 回落兜底（默认 24h）
        expect(est.details['opencode-go']!.estimated).toBe(false);
        expect(est.details['opencode-go']!.ttlMs).toBe(24 * HOUR);
    });
});
