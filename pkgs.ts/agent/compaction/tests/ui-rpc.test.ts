// ui-rpc.test.ts —— 压缩包 UI RPC（compact.ui.contextPanel）的纯快照口径。
//
// 为什么要钉：bot 靠它读「上下文面板实际展示什么」，所以每个字段都要与
// ContextPanel / CostForecastChart 的取数口径一致（占用百分比 / 滑条夹取 /
// 历史柱过滤排序截断 / 两档金额按开关取单值）。

import { describe, expect, it } from 'vitest';

import {
    COMPACT_UI_MAX_BARS,
    compactPanelSnapshot,
    compactRequestPoints,
    createCompactUiRpc,
    type CompactUiEstimate,
    type CompactUiPort,
    type CompactUiRequestRow,
    type CompactUiSessionInfo,
} from '../src/ui-rpc';

const estimateFixture = (overrides: Partial<CompactUiEstimate> = {}): CompactUiEstimate => ({
    tokens: 100_000,
    retainedTokens: 20_000,
    foldTokens: 80_000,
    fixedTokens: 12_000,
    noCompress: { tokens: 112_000, cached: 0.012, uncached: 0.06 },
    compress: { tokens: 0, cached: 0, uncached: 0 },
    after: { tokens: 40_000, cached: 0.004, uncached: 0.02 },
    nextTokens: 40_000,
    ...overrides,
});

const sessionOf = (
    botId: string,
    overrides: Partial<CompactUiSessionInfo['stats']> = {},
): CompactUiSessionInfo => ({
    botId,
    name: `bot-${botId}`,
    modelKey: `deepseek/deepseek-chat`,
    stats: { tokens: 10_000, turns: 5, windowTokens: 200_000, budget: { keepTurns: 1 }, ...overrides },
});

const rowOf = (id: number, overrides: Partial<CompactUiRequestRow> = {}): CompactUiRequestRow => ({
    id,
    at: 1_000 + id,
    cost: 0.001 * id,
    modelKey: 'deepseek/deepseek-chat',
    kind: 'main',
    turn: 1,
    step: id,
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: null,
    durationMs: 100,
    status: 'ok',
    ...overrides,
});

function portOf(options: {
    sessions?: CompactUiSessionInfo[];
    rows?: CompactUiRequestRow[];
    estimate?: CompactUiEstimate;
} = {}): CompactUiPort {
    return {
        sessionsOf: () => options.sessions ?? [sessionOf('b1')],
        estimateOf: () => options.estimate ?? estimateFixture(),
        requestRowsOf: () => options.rows ?? [],
    };
}

describe('compactRequestPoints（柱状图历史柱口径）', async () => {
    it('只取有金额的行，按 (at, id) 升序，留最近 MAX_BARS 根', async () => {
        const rows: CompactUiRequestRow[] = [
            rowOf(2, { at: 20 }),
            rowOf(1, { at: 20 }),
            rowOf(3, { at: 10 }),
            rowOf(4, { cost: null }),
        ];
        const points = compactRequestPoints(rows);
        expect(points.map((point) => point.id)).toEqual([3, 1, 2]);
        expect(points.every((point) => typeof point.cost === 'number')).toBe(true);

        const many = Array.from({ length: COMPACT_UI_MAX_BARS + 5 }, (_, index) => rowOf(index + 1));
        expect(compactRequestPoints(many)).toHaveLength(COMPACT_UI_MAX_BARS);
        expect(compactRequestPoints(many)[0]?.id).toBe(6);
    });
});

describe('compactPanelSnapshot（面板语义快照）', async () => {
    it('信息区：占用 token 求和、百分比按第一个 bot 的窗口算、每 bot 一行', async () => {
        const snapshot = await compactPanelSnapshot(
            portOf({
                sessions: [
                    sessionOf('b1', { tokens: 10_000, turns: 5, windowTokens: 200_000 }),
                    sessionOf('b2', { tokens: 5_000, turns: 3, windowTokens: 100_000 }),
                ],
            }),
            { id: 'task:t-001' },
        );
        expect(snapshot.chatId).toBe('task:t-001');
        expect(snapshot.botId).toBe('b1');
        expect(snapshot.info.usedTokens).toBe(15_000);
        expect(snapshot.info.windowTokens).toBe(200_000);
        expect(snapshot.info.percent).toBe(8);
        expect(snapshot.info.turns).toBe(5);
        expect(snapshot.info.rows.map((row) => [row.botId, row.percent])).toEqual([
            ['b1', 5],
            ['b2', 5],
        ]);
        expect(snapshot.tabs).toEqual(['recall', 'summary', 'reset']);
        expect(snapshot.tab).toBe('recall');
    });

    it('滑条：缺省 = 服务端预算；显式 keepTurns 夹到 [0, maxKeep]（上限 = 各会话最大轮数）', async () => {
        const sessions = [sessionOf('b1', { turns: 3 }), sessionOf('b2', { turns: 8 })];
        const byDefault = await compactPanelSnapshot(portOf({ sessions }), { id: 'c' });
        expect(byDefault.keepTurns).toEqual({ value: 1, max: 8, default: 1 });

        const clampedLow = await compactPanelSnapshot(portOf({ sessions }), { id: 'c', keepTurns: 0 });
        expect(clampedLow.keepTurns.value).toBe(0);

        const clampedHigh = await compactPanelSnapshot(portOf({ sessions }), { id: 'c', keepTurns: 99 });
        expect(clampedHigh.keepTurns.value).toBe(8);

        const noBudget = await compactPanelSnapshot(portOf({ sessions: [sessionOf('b1', { turns: 0 })] }), { id: 'c' });
        expect(noBudget.keepTurns).toEqual({ value: 1, max: 1, default: 1 });
    });

    it('请求的 keepTurns / strategy 原样传给预估端口（与 chat.compactEstimate 同源）', async () => {
        const calls: Array<{ botId: string; keepTurns: number; strategy: 'recall' | 'summary' }> = [];
        const port: CompactUiPort = {
            ...portOf(),
            estimateOf: (_chatId, botId, options) => {
                calls.push({ botId, ...options });
                return estimateFixture();
            },
        };
        await compactPanelSnapshot(port, { id: 'c', keepTurns: 2, strategy: 'summary' });
        expect(calls).toEqual([{ botId: 'b1', keepTurns: 2, strategy: 'summary' }]);
    });

    it('预估虚柱：默认有缓存取 cached 档，开关关掉取 uncached 档，另一档进 other', async () => {
        const cached = await compactPanelSnapshot(portOf(), { id: 'c' });
        expect(cached.chart.useCached).toBe(true);
        expect(cached.chart.forecast.compress).toEqual({ tokens: 0, value: 0, other: 0 });
        expect(cached.chart.forecast.after).toEqual({ tokens: 40_000, value: 0.004, other: 0.02 });

        const uncached = await compactPanelSnapshot(portOf(), { id: 'c', useCached: false, strategy: 'summary' });
        expect(uncached.chart.useCached).toBe(false);
        expect(uncached.chart.optionLabel).toBe('摘要');
        expect(uncached.chart.forecast.after).toEqual({ tokens: 40_000, value: 0.02, other: 0.004 });
        expect(uncached.tab).toBe('summary');
    });

    it('柱状图：带最近 32 根历史柱，缺省 useCached；没有价目时不给 value', async () => {
        const rows = Array.from({ length: 40 }, (_, index) => rowOf(index + 1));
        const snapshot = await compactPanelSnapshot(
            portOf({ rows, estimate: estimateFixture({ after: { tokens: 5000 } }) }),
            { id: 'c' },
        );
        expect(snapshot.chart.maxBars).toBe(COMPACT_UI_MAX_BARS);
        expect(snapshot.chart.requests).toHaveLength(COMPACT_UI_MAX_BARS);
        expect(snapshot.chart.requests[0]?.id).toBe(9);
        expect(snapshot.chart.forecast.after).toEqual({ tokens: 5000 });
    });

    it('房间没有会话 / 指名的 bot 不在房间里 → 明确报错', async () => {
        await expect(compactPanelSnapshot(portOf({ sessions: [] }), { id: 'c' })).rejects.toThrow('还没有会话');
        await expect(compactPanelSnapshot(portOf(), { id: 'c', botId: 'nobody' })).rejects.toThrow('没有 bot nobody');
    });
});

describe('createCompactUiRpc（贡献形状）', async () => {
    it('namespace = compact（挂成 compact.ui.contextPanel），handler 直接返回快照', async () => {
        const piece = createCompactUiRpc(portOf());
        expect(piece.namespace).toBe('compact');
        const handler = piece.handlers as {
            contextPanel: (opts: { input: { id: string } }) => ReturnType<typeof compactPanelSnapshot>;
        };
        const snapshot = await handler.contextPanel({ input: { id: 'c' } });
        expect(snapshot.info.rows).toHaveLength(1);
        expect(snapshot.chart.forecast.after.value).toBe(0.004);
    });
});
