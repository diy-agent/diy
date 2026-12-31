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
    COLUMNS,
    compactColumnWidths,
    DEFAULT_COLUMN_WIDTHS,
    filterEntriesByKind,
    keyOfEntry,
    KindFilter,
    kindsOf,
    ledgerEntriesOf,
    LedgerTable,
    nextSelection,
    previousRequestOf,
    sortLedgerEntries,
    toolRowOf,
    totalWidthOf,
    type LedgerEntry,
    type LedgerRow,
    type LedgerTurn,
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
            attrs: { 'diy.request.messages_bytes': 100, 'diy.request.tools_bytes': 32_000 },
        });
        const small = entryOf({
            turnId: 't',
            turnNumber: 1,
            rowIndex: 1,
            at: '2026-12-11T10:01:00.000+0800',
            attrs: { 'diy.request.messages_bytes': 5000 },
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
        for (const label of ['类型', '时间', '轮', '总耗时', 'tok', '花费']) expect(html).toContain(label);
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

// ── u91（2026-12-12 用户裁）：列结构重做 ──────────────────────────────
//
// 用户原话：「轮：只显示数字，再加一个步列显示数字」「第三列没有列名，导致表头乱了」
// 「tok 两分开两列」「583.19s 那是啥列？和后面耗时有啥区别 → 那就加一列，耗时是重要指标」
// 「如果表格宽度过宽，给予左右滚动条」。
//
//   L1 表头 12 列、顺序固定、每列都有列名（类型 / 内容也有）
//   L2 **不再按容器宽隐列**（旧那套 `hidden @xl:table-cell` 会让表头与格子错位）
//   L3 步号：一次请求开一步，它之后的工具算这一步（轮首压缩没有步号）
//   L4 tok 拆成入 / 出两列；轮耗时与耗时是两列两个数
//   L5 表格装不下靠外层横向滚动（`overflow-x-auto` + 表本身 `min-w-max`）
describe('L 列结构（u91）', () => {
    const turnRows = [
        { kind: 'compact', title: '压缩', at: '2026-12-12T10:00:00.000+0800', failed: false, metrics: [], attrs: {} },
        {
            kind: 'request',
            title: '模型请求',
            subtitle: 'deepseek-v4.1-flash',
            at: '2026-12-12T10:00:01.000+0800',
            durationMs: 1200,
            failed: false,
            metrics: [],
            attrs: { 'gen_ai.usage.input_tokens': 21000, 'gen_ai.usage.output_tokens': 87 },
        },
        { kind: 'tool', title: '工具 bash', at: '2026-12-12T10:00:03.000+0800', durationMs: 900, failed: false, metrics: [], attrs: {} },
        {
            kind: 'request',
            title: '模型请求',
            subtitle: 'deepseek-v4.1-flash',
            at: '2026-12-12T10:00:05.000+0800',
            durationMs: 800,
            failed: false,
            metrics: [],
            attrs: { 'gen_ai.usage.input_tokens': 22000, 'gen_ai.usage.output_tokens': 12 },
        },
    ] as unknown as Parameters<typeof ledgerEntriesOf>[0][number]['rows'];
    const turns = [
        { turnId: 'turn-l1', at: '2026-12-12T10:00:00.000+0800', durationMs: 583190, failed: false, rows: turnRows },
    ] as unknown as Parameters<typeof ledgerEntriesOf>[0];
    const entries = ledgerEntriesOf(turns);
    const html = renderToStaticMarkup(
        <LedgerTable
            entries={entries}
            sort={{ key: 'at', desc: false }}
            onSortChange={() => undefined}
            selectedKey={null}
            onOpen={() => undefined}
        />,
    );
    const headerRow = html.slice(html.indexOf('<thead'), html.indexOf('</thead>'));

    it('L1 表头 11 列、顺序固定（2026-12-19 用户改：类型最前、花费提前、去轮耗时）', () => {
        const labels = ['类型', '时间', '轮', '步', '花费', '内容', 'tok 入', 'tok 出', '首字耗时', '总耗时', '字节数'];
        let cursor = -1;
        for (const label of labels) {
            const at = headerRow.indexOf(`>${label}`);
            expect(at).toBeGreaterThan(cursor);
            cursor = at;
        }
        // `<thead` 也以 `<th` 开头，所以按 `<th ` / `<th>` 数（踩过一次：数出 13 列）
        expect((headerRow.replace(/<thead/g, '').match(/<th[ >]/g) ?? []).length).toBe(labels.length);
    });

    it('L1b 花费列标口径（表头 hint = 含 cache 折扣；旧 span 的花费格悬停显示自报的 diy.cost.basis）', () => {
        expect(COLUMNS.find((column) => column.id === 'cost')?.hint).toContain('cache');
        const oldEntry = entryOf({
            turnId: 'turn-old',
            turnNumber: 1,
            rowIndex: 0,
            at: '2026-12-11T10:00:00.000+0800',
            attrs: { 'diy.cost.basis': '一次调用 · 输入全价 + 输出 · 不含 cache 折扣' },
        });
        const oldHtml = renderToStaticMarkup(
            <LedgerTable
                entries={[oldEntry]}
                sort={{ key: 'at', desc: false }}
                onSortChange={() => undefined}
                selectedKey={null}
                onOpen={() => undefined}
            />,
        );
        expect(oldHtml).toContain('title="一次调用 · 输入全价 + 输出 · 不含 cache 折扣"');
    });

    it('L2 不再按容器宽隐列（没有 hidden @xl 这类类名）', () => {
        expect(html).not.toMatch(/hidden @(xl|3xl|4xl):table-cell/);
    });

    it('L3 步号：请求开一步、工具跟着这一步、轮首压缩没有步号', () => {
        expect(entries.map((entry) => entry.stepNumber ?? null)).toEqual([null, 1, 1, 2]);
    });

    it('L4 tok 拆两列；总耗时/首字耗时各自成列（轮耗时列已按用户给定去掉）', () => {
        expect(html).toContain('21000');
        expect(html).toContain('22000');
        expect(html).not.toContain('21000→87');
        expect(html).toContain('1.20s');
        expect(html).not.toContain('583.19s');
    });

    it('L5 装不下靠外层横向滚动 + 表是 table-fixed + colgroup（列宽由 widths 决定）', () => {
        expect(html).toContain('overflow-x-auto');
        expect(html).toContain('table-fixed');
        expect(html).toContain('<colgroup>');
    });
});

// ── R（2026-12-19 用户）：列宽可拖拽 + 自动列宽紧凑模式 ─────────────
describe('R 列宽可拖拽 / 自动列宽', () => {
    it('给 onWidthChange 时表头每列都有拖拽手柄', () => {
        const entries = [entryOf({ turnId: 'turn-a', turnNumber: 1, rowIndex: 0, at: '2026-12-11T10:00:00.000+0800' })];
        const html = renderToStaticMarkup(
            <LedgerTable
                entries={entries}
                sort={{ key: 'at', desc: false }}
                onSortChange={() => undefined}
                selectedKey={null}
                onOpen={() => undefined}
                onWidthChange={() => undefined}
            />,
        );
        expect(html).toContain('role="separator"');
        expect(html).toContain('cursor-col-resize');
        // 11 列，每列一个手柄
        expect((html.match(/cursor-col-resize/g) ?? []).length).toBe(11);
    });

    it('不给 onWidthChange 就没有手柄（SSR / 只读场景不出现拖拽面）', () => {
        const entries = [entryOf({ turnId: 'turn-a', turnNumber: 1, rowIndex: 0, at: '2026-12-11T10:00:00.000+0800' })];
        const html = renderToStaticMarkup(
            <LedgerTable
                entries={entries}
                sort={{ key: 'at', desc: false }}
                onSortChange={() => undefined}
                selectedKey={null}
                onOpen={() => undefined}
            />,
        );
        expect(html).not.toContain('cursor-col-resize');
    });

    it('自动列宽：按内容量出的宽度比缺省小（紧凑），且每个列 id 都有', () => {
        const entries = [
            entryOf({ turnId: 'turn-a', turnNumber: 1, rowIndex: 0, at: '2026-12-11T10:00:00.000+0800' }),
        ];
        const widths = compactColumnWidths(entries);
        for (const id of ['type', 'at', 'turn', 'step', 'cost', 'content', 'input', 'output', 'ttfb', 'duration', 'bytes']) {
            expect(typeof widths[id]).toBe('number');
            expect(widths[id]).toBeGreaterThanOrEqual(44);
        }
        // 缺省 content 360px，短内容下紧凑宽度更小
        expect(widths['content']).toBeLessThan(DEFAULT_COLUMN_WIDTHS['content']!);
        expect(totalWidthOf(widths)).toBeLessThan(totalWidthOf(DEFAULT_COLUMN_WIDTHS));
    });
});

// ── u92（2026-12-12 用户裁）：按事件类型多选过滤 ─────────────────────
//
// 用户原话：「执行表格增加过滤选项，可以勾选多种事件类型，比如压缩和模型请求，
// 这样可以只关注模型请求」。
//
//   M1 空集 = 不筛（不是「全都不要」——否则点掉最后一枚 chip 会得到一张空表）
//   M2 只藏行：轮号 / 步号不重排（它们是现场编号）
//   M3 chip 只列数据里真出现过的类型，且 `aria-pressed` 说得出现在筛了什么
describe('M 类型过滤（u92）', () => {
    const rows = [
        { kind: 'compact', title: '压缩', at: '2026-12-12T10:00:00.000+0800', failed: false, metrics: [], attrs: {} },
        { kind: 'request', title: '模型请求', at: '2026-12-12T10:00:01.000+0800', failed: false, metrics: [], attrs: {} },
        { kind: 'tool', title: '工具 bash', at: '2026-12-12T10:00:02.000+0800', failed: false, metrics: [], attrs: {} },
        { kind: 'request', title: '模型请求', at: '2026-12-12T10:00:03.000+0800', failed: false, metrics: [], attrs: {} },
    ] as unknown as Parameters<typeof ledgerEntriesOf>[0][number]['rows'];
    const entries = ledgerEntriesOf([
        { turnId: 'turn-m', at: '2026-12-12T10:00:00.000+0800', durationMs: 3000, failed: false, rows },
    ] as unknown as Parameters<typeof ledgerEntriesOf>[0]);

    it('M1 空集 = 全显示；选「模型请求」只留请求行', () => {
        expect(filterEntriesByKind(entries, [])).toHaveLength(4);
        const onlyRequest = filterEntriesByKind(entries, ['request']);
        expect(onlyRequest.map((entry) => entry.row.title)).toEqual(['模型请求', '模型请求']);
    });

    it('M2 只藏行：留下的行仍带原来的轮号 / 步号（不重排、不重编号）', () => {
        const onlyRequest = filterEntriesByKind(entries, ['request']);
        expect(onlyRequest.map((entry) => `${String(entry.turnNumber)}-${String(entry.stepNumber)}`)).toEqual([
            '1-1',
            '1-2',
        ]);
        // 工具那次请求之间的工具行被藏掉后，第二步的步号仍是 2（不是 1）
        expect(entries.map((entry) => entry.stepNumber ?? null)).toEqual([null, 1, 1, 2]);
    });

    it('M3 chip 只列真出现过的类型；筛着的时候 aria-pressed 说得出来', () => {
        expect(kindsOf(entries)).toEqual(['request', 'tool', 'compact']);
        const html = renderToStaticMarkup(
            <KindFilter available={kindsOf(entries)} active={['request']} onChange={() => undefined} />,
        );
        expect(html).toContain('模型请求');
        expect(html).toContain('工具');
        expect(html).toContain('压缩');
        expect(html).toContain('aria-pressed="true"');
        expect(html).toContain('aria-pressed="false"');
        // 没有「轮头」这种数据里不存在的类型（chip 不该永远空着）
        expect(html).not.toContain('轮头');
    });
});

// ── C 行上「核心信息」与对话页同一句（u98，2026-12-13）────────────────
//
// 用户原话：「执行的每个 event 需要抽取最重要、最明显的和对话页面一致的核心信息展示到行上，
// 不然无法对齐，参考 dsh 的实现」。判据：工具行显示的是 `intentOf ?? toolTargetOf`
// （与对话页同一份函数），不是自己 `slice(0, 60)` 切出来的一坨半截 JSON。

describe('C 工具行：与对话页同一句（intent 优先，其次命令/路径）', () => {
    const spanOf = (attrs: Record<string, unknown>): Parameters<typeof toolRowOf>[0] => ({
        name: 'diy.tool.bash',
        at: '2026-12-12T10:00:00.000+0800',
        attrs,
    });

    it('C1 bash：有 description 就显示那句话 · cwd（对话页也这么显示）', () => {
        const row = toolRowOf(
            spanOf({
                'gen_ai.tool.name': 'bash',
                'langfuse.observation.input': JSON.stringify({
                    command: 'rg -n foo src && echo done',
                    cwd: '/Users/you/git/diy/diy',
                    description: '在源码里找 foo',
                }),
            }),
        );
        expect(row.title).toBe('工具 bash');
        // 用户 2026-12-13：「bash 显示 description/cwd」—— 同一个 `./sha.sh` 在不同目录是两个意思，
        // 所以两句都要在行上；家目录缩成 `~`（绝对路径留在展开的指标里）
        expect(row.subtitle).toBe('在源码里找 foo · ~/git/diy/diy');
    });

    it('C2 bash：没有 description 就显示命令首段（不是整串 JSON）', () => {
        const row = toolRowOf(
            spanOf({
                'gen_ai.tool.name': 'bash',
                'langfuse.observation.input': JSON.stringify({ command: 'rg -n foo src && echo done' }),
            }),
        );
        expect(row.subtitle).toBe('rg -n foo src');
        expect(row.subtitle).not.toContain('{');
    });

    it('C3 写文件：显示文件名（和对话页一样，不显示绝对路径）', () => {
        const row = toolRowOf(
            spanOf({
                'gen_ai.tool.name': 'write',
                'langfuse.observation.input': JSON.stringify({ path: '/tmp/a/b/notes.md', content: 'x' }),
            }),
        );
        expect(row.subtitle).toBe('notes.md');
    });

    it('C4 入参被写侧截断（`…(+N chars)` 尾巴）时也不许吐半截 JSON', () => {
        const row = toolRowOf(
            spanOf({
                'gen_ai.tool.name': 'bash',
                'langfuse.observation.input': '{"command":"rg -n foo src","descript…(+42 chars)',
            }),
        );
        expect(row.subtitle ?? '').not.toContain('{"command"');
    });
});

describe('上一步模型请求（差异页签基线）', () => {
    const requestRow = (requestIndex: number): LedgerRow =>
        ({
            kind: 'request',
            title: '模型请求',
            at: '2026-12-18T10:00:00',
            failed: false,
            metrics: [],
            attrs: {},
            requestIndex,
        }) as LedgerRow;
    const turnOf = (turnId: string, requests: number[]): LedgerTurn => ({
        turnId,
        at: '2026-12-18T10:00:00',
        failed: false,
        rows: requests.map(requestRow),
    });

    it('同轮第 2 次请求 → 同轮第 1 次', () => {
        const turns = [turnOf('t2', [1, 2]), turnOf('t1', [1])];
        expect(previousRequestOf(turns, 't2', requestRow(2))).toEqual({ turnId: 't2', seq: 1 });
    });

    it('本轮第 1 次请求 → 上一轮最后一次请求（一轮只发一次也能比较）', () => {
        const turns = [turnOf('t2', [1]), turnOf('t1', [1, 2])];
        expect(previousRequestOf(turns, 't2', requestRow(1))).toEqual({ turnId: 't1', seq: 2 });
    });

    it('会话的第一次请求 → 没有上一步', () => {
        const turns = [turnOf('t1', [1])];
        expect(previousRequestOf(turns, 't1', requestRow(1))).toBeUndefined();
    });
});

describe('V 看图请求（vision）单独一类', () => {
    const rowOf = (kind: 'request' | 'vision', title: string) => ({
        kind,
        title,
        at: '2026-12-18T10:00:00.000+0800',
        failed: false,
        metrics: [],
        attrs: {},
    });
    const rows = [
        rowOf('request', '模型请求'),
        rowOf('vision', '看图请求'),
        rowOf('request', '模型请求'),
    ] as unknown as Parameters<typeof ledgerEntriesOf>[0][number]['rows'];
    const entries = ledgerEntriesOf([
        { turnId: 'turn-v', at: '2026-12-18T10:00:00.000+0800', durationMs: 3000, failed: false, rows },
    ] as unknown as Parameters<typeof ledgerEntriesOf>[0]);

    it('V1 步号只给主请求（vision 不占步号，显示 —）', () => {
        expect(entries.map((entry) => entry.stepNumber ?? null)).toEqual([1, null, 2]);
    });

    it('V2 筛选项里有「看图请求」；选它只留 vision 行', () => {
        expect(kindsOf(entries)).toEqual(['request', 'vision']);
        expect(filterEntriesByKind(entries, ['vision']).map((entry) => entry.row.title)).toEqual(['看图请求']);
        const html = renderToStaticMarkup(
            <KindFilter available={kindsOf(entries)} active={[]} onChange={() => undefined} />,
        );
        expect(html).toContain('看图请求');
    });
});
