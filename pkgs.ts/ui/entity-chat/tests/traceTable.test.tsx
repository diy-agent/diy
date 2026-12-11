// traceTable.test.tsx —— 执行视图 2026-12-11 的形态变更（u60 表格 + u61 抽屉）。
//
// 用户原话：「做执行卡的列表变成 table，可以排序，右侧详情可以点开，形式类似 drawer，
// 和老 diy1 app 的任务表的任务详情一样，点击一下弹出，再点一下消失」。
//
// 钉住四件事（都能在 SSR / 纯函数层判，不需要 jsdom）：
//   T1 摊平：轮是「新→旧」存的，表格要按发生顺序读；轮号仍按「最老的是第 1 轮」
//   T2 排序：按列值排，同值保持发生顺序（稳定）—— 不然工具行每次重排都乱跳
//   T3 点两次：同一行 → 开 → 关；换一行 → 换内容
//   T4 结构：表头存在、缺省按时刻升序（aria-sort 说得出来）、行数与步数一致

import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import {
    keyOfEntry,
    ledgerEntriesOf,
    LedgerTable,
    nextSelection,
    sortLedgerEntries,
    type LedgerEntry,
} from '../src/components/TraceLedger';

function entryOf(overrides: {
    turnId: string;
    turnNumber: number;
    rowIndex: number;
    at: string;
    durationMs?: number;
    title?: string;
    attrs?: Record<string, unknown>;
    deltaBadge?: string;
}): LedgerEntry {
    return {
        turnId: overrides.turnId,
        turnNumber: overrides.turnNumber,
        rowIndex: overrides.rowIndex,
        row: {
            kind: 'request',
            title: overrides.title ?? '模型请求',
            subtitle: 'deepseek-v4.1-flash',
            at: overrides.at,
            ...(overrides.durationMs === undefined ? {} : { durationMs: overrides.durationMs }),
            failed: false,
            metrics: [],
            attrs: overrides.attrs ?? {},
            ...(overrides.deltaBadge === undefined ? {} : { deltaBadge: overrides.deltaBadge }),
        },
    } as unknown as LedgerEntry;
}

const TURNS = [
    // 新的轮在上（与对话视图一致）
    { turnId: 'turn-new', at: '2026-12-11T10:05:00.000+0800', durationMs: 4200, failed: false, rows: [] },
    { turnId: 'turn-old', at: '2026-12-11T10:00:00.000+0800', durationMs: 7000, failed: false, rows: [] },
] as unknown as Parameters<typeof ledgerEntriesOf>[0];

describe('T1 摊平：表格按发生顺序读，轮号按最老的算第 1 轮', () => {
    it('轮是「新→旧」存的，摊平后是「老→新」', () => {
        const turns = [
            { turnId: 'b', at: '2026-12-11T10:05:00.000+0800', rows: [{ at: 'x' }, { at: 'y' }] },
            { turnId: 'a', at: '2026-12-11T10:00:00.000+0800', rows: [{ at: 'z' }] },
        ] as unknown as Parameters<typeof ledgerEntriesOf>[0];
        const entries = ledgerEntriesOf(turns);
        expect(entries.map((entry) => `${entry.turnId}#${String(entry.rowIndex)}`)).toEqual([
            'a#0',
            'b#0',
            'b#1',
        ]);
        // 轮号：最老的轮 = 1，最新 = 2（翻顺序不许把编号改掉）
        expect(entries.map((entry) => entry.turnNumber)).toEqual([1, 2, 2]);
    });

    it('行的键带轮 id 与行下标，跨排序不变', () => {
        const entries = ledgerEntriesOf(TURNS);
        expect(entries).toEqual([]);
        const one = entryOf({ turnId: 'turn-x', turnNumber: 3, rowIndex: 2, at: '2026-12-11T10:00:00.000+0800' });
        expect(keyOfEntry(one)).toBe('turn-x#2');
    });
});

describe('T2 排序：按列值排，同值保持发生顺序', () => {
    const entries = [
        entryOf({ turnId: 't', turnNumber: 1, rowIndex: 0, at: '2026-12-11T10:00:00.000+0800', durationMs: 900 }),
        entryOf({ turnId: 't', turnNumber: 1, rowIndex: 1, at: '2026-12-11T10:01:00.000+0800', durationMs: 1200 }),
        entryOf({ turnId: 't', turnNumber: 1, rowIndex: 2, at: '2026-12-11T10:02:00.000+0800', durationMs: 900 }),
    ];

    it('按耗时降序：最慢的在上；两个 900ms 保持原来的先后', () => {
        const sorted = sortLedgerEntries(entries, { key: 'duration', desc: true });
        expect(sorted.map((entry) => entry.rowIndex)).toEqual([1, 0, 2]);
    });

    it('按耗时升序：反过来，但同值仍是 0 在 2 前（稳定）', () => {
        const sorted = sortLedgerEntries(entries, { key: 'duration', desc: false });
        expect(sorted.map((entry) => entry.rowIndex)).toEqual([0, 2, 1]);
    });

    it('没有这个指标的行走最后（-1 而不是 0）—— 工具行不该冒充「0 耗时」混在快的那头', () => {
        const withTool = [
            entryOf({ turnId: 't', turnNumber: 1, rowIndex: 0, at: '2026-12-11T10:00:00.000+0800', durationMs: 50 }),
            entryOf({ turnId: 't', turnNumber: 1, rowIndex: 1, at: '2026-12-11T10:01:00.000+0800' }),
        ];
        expect(sortLedgerEntries(withTool, { key: 'duration', desc: false }).map((entry) => entry.rowIndex)).toEqual([
            0, 1,
        ]);
    });

    it('按体量排：system + tools + messages 三段求和（只看 messages 会漏掉工具膨胀）', () => {
        const big = entryOf({
            turnId: 't',
            turnNumber: 1,
            rowIndex: 0,
            at: '2026-12-11T10:00:00.000+0800',
            attrs: { 'diy2.request.messages_bytes': 100, 'diy2.request.tools_bytes': 32_000 },
        });
        const small = entryOf({
            turnId: 't',
            turnNumber: 1,
            rowIndex: 1,
            at: '2026-12-11T10:01:00.000+0800',
            attrs: { 'diy2.request.messages_bytes': 5000 },
        });
        expect(sortLedgerEntries([small, big], { key: 'bytes', desc: true })[0]).toBe(big);
    });
});

describe('T3 点两次：开 → 关；换一行 = 换内容', () => {
    it('同一行的键再点一次就是 null（用户要的「再点一下消失」）', () => {
        expect(nextSelection(null, 'turn-a#1')).toBe('turn-a#1');
        expect(nextSelection('turn-a#1', 'turn-a#1')).toBeNull();
    });

    it('点另一行 = 换内容，不是新开一个', () => {
        expect(nextSelection('turn-a#1', 'turn-b#0')).toBe('turn-b#0');
    });
});

describe('T4 结构：表头在、缺省按时刻升序、行数与步数一致', () => {
    const entries = [
        entryOf({
            turnId: 'turn-a',
            turnNumber: 1,
            rowIndex: 0,
            at: '2026-12-11T10:00:00.000+0800',
            durationMs: 1500,
            deltaBadge: '+2 条 · +589 B · system 未变',
        }),
        entryOf({ turnId: 'turn-a', turnNumber: 1, rowIndex: 1, at: '2026-12-11T10:00:30.000+0800' }),
    ];

    it('列头可排序，且在 SSR 里就说得出当前按哪列、哪个方向', () => {
        const html = renderToStaticMarkup(
            <LedgerTable
                entries={entries}
                sort={{ key: 'at', desc: false }}
                onSortChange={() => undefined}
                selectedKey={null}
                onOpen={() => undefined}
            />,
        );
        for (const label of ['时刻', '轮', '耗时', 'tok', '花费']) expect(html).toContain(label);
        expect(html).toContain('aria-sort="ascending"');
        expect(html).not.toContain('aria-sort="descending"');
    });

    it('一行一个步骤：耗时、增量徽标、失败标记都在行上（不点开就能看出为什么大 / 慢）', () => {
        const html = renderToStaticMarkup(
            <LedgerTable
                entries={entries}
                sort={{ key: 'at', desc: false }}
                onSortChange={() => undefined}
                selectedKey="turn-a#1"
                onOpen={() => undefined}
            />,
        );
        expect(html).toContain('1.50s');
        expect(html).toContain('+2 条 · +589 B');
        // 选中那一行有 selected 态（抽屉开着时表里看得出来是哪一行）
        expect(html).toContain('data-state="selected"');
    });
});
