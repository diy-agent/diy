// code-diff.ts —— 行级 diff（LCS）+ 折成「改动块」。纯函数，不碰 DOM。
//
// ── 出处 ──
//   这两个函数不是我这次现写的：diy1 的上下文试验场早就做过一遍，见
//   `apps/diy-app/src/shared/line-diff.ts` 与 `shared/context/diff-view.ts`
//   （用户 2026-12-10：「即实际的 history 消息的比较，这个以前做过，你搜一下」）。
//   那边是 Solid 的 renderer，这边是 React 的包 —— 纯函数部分原样搬过来，改成仓库风格。
//
// ── 代价（照搬那段基准）──
//   O(n×m) 两维 DP：40 行 <5ms、200 行 ~5ms、1000 行 ~120ms、3000 行 ~1.1s。
//   用在「点开某一步看差异」这种一次性动作上可接受；**不要**放进实时更新的路径。
//   真要大文本/实时，顺序是：限流 → 换线性空间 Myers → Worker。

export interface DiffLine {
    /** `' '` 原文 / `'-'` 删除 / `'+'` 新增 */
    readonly t: ' ' | '-' | '+';
    readonly s: string;
}

/** 朴素 LCS 行 diff */
export function lineDiff(before: string, after: string): DiffLine[] {
    const a = before.split('\n');
    const b = after.split('\n');
    const n = a.length;
    const m = b.length;
    const width = m + 1;
    const dp = new Int32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i -= 1) {
        for (let j = m - 1; j >= 0; j -= 1) {
            dp[i * width + j] =
                a[i] === b[j]
                    ? dp[(i + 1) * width + j + 1]! + 1
                    : Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
        }
    }
    const out: DiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            out.push({ t: ' ', s: a[i]! });
            i += 1;
            j += 1;
        } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
            out.push({ t: '-', s: a[i]! });
            i += 1;
        } else {
            out.push({ t: '+', s: b[j]! });
            j += 1;
        }
    }
    while (i < n) {
        out.push({ t: '-', s: a[i]! });
        i += 1;
    }
    while (j < m) {
        out.push({ t: '+', s: b[j]! });
        j += 1;
    }
    return out;
}

/** 一行 diff 配上旧/新两侧行号（`null` = 这一侧没有这一行） */
export interface NumberedDiffLine {
    readonly t: ' ' | '-' | '+';
    readonly s: string;
    readonly oldNo: number | null;
    readonly newNo: number | null;
}

/** 折叠形态的一行：要么是真行，要么是被折掉的「N 行未变」 */
export type DiffRow =
    | { readonly kind: 'line'; readonly line: NumberedDiffLine }
    | {
          readonly kind: 'gap';
          readonly count: number;
          /** 空隙覆盖的平铺 diff 下标（闭区间）：展开时按它切回来 */
          readonly fromIdx: number;
          readonly toIdx: number;
          /** 稳定 key（同一份 diff 内唯一，用来记「哪几个空隙被展开了」） */
          readonly id: string;
          /** 尾部截断标记（超过 maxLines 时只剩这一行） */
          readonly truncated?: boolean;
      };

/** 给平铺 diff 补行号 */
export function numberDiff(diff: readonly DiffLine[]): NumberedDiffLine[] {
    let oldNo = 0;
    let newNo = 0;
    return diff.map((line) => {
        const oldN = line.t === '+' ? null : (oldNo += 1);
        const newN = line.t === '-' ? null : (newNo += 1);
        return { t: line.t, s: line.s, oldNo: oldN, newNo: newN };
    });
}

const gapId = (fromIdx: number, truncated = false): string => `gap:${String(fromIdx)}${truncated ? ':trunc' : ''}`;

/**
 * 折成 hunk：改动行各留 ±`context` 行上下文，其余折成 `gap`。
 *
 * 没改动的行（全是 `' '`）→ 返回 `[]`：调用方据此显示「无实质变化」，
 * 而不是摊一大堆原文让人自己找。超过 `maxLines` 直接截断（几千行的 diff 会把页面拖死）。
 */
export function foldDiff(diff: readonly DiffLine[], opts: { context?: number; maxLines?: number } = {}): DiffRow[] {
    const ctx = Math.max(0, opts.context ?? 3);
    const numbered = numberDiff(diff);
    const changed: number[] = [];
    numbered.forEach((line, index) => {
        if (line.t !== ' ') changed.push(index);
    });
    if (changed.length === 0) return [];

    const ranges: [number, number][] = [];
    for (const index of changed) {
        const from = Math.max(0, index - ctx);
        const to = Math.min(numbered.length - 1, index + ctx);
        const last = ranges[ranges.length - 1];
        if (last !== undefined && from <= last[1] + 1) last[1] = Math.max(last[1], to);
        else ranges.push([from, to]);
    }

    const rows: DiffRow[] = [];
    let cursor = 0;
    const maxLines = opts.maxLines ?? 400;
    for (const [from, to] of ranges) {
        if (from > cursor) {
            const count = from - cursor;
            rows.push({ kind: 'gap', count, fromIdx: cursor, toIdx: from - 1, id: gapId(cursor) });
        }
        for (let index = from; index <= to; index += 1) {
            rows.push({ kind: 'line', line: numbered[index]! });
            if (rows.length >= maxLines) {
                rows.push({
                    kind: 'gap',
                    count: numbered.length - index - 1,
                    fromIdx: index + 1,
                    toIdx: numbered.length - 1,
                    id: gapId(index + 1, true),
                    truncated: true,
                });
                return rows;
            }
        }
        cursor = to + 1;
    }
    if (cursor < numbered.length) {
        const count = numbered.length - cursor;
        rows.push({ kind: 'gap', count, fromIdx: cursor, toIdx: numbered.length - 1, id: gapId(cursor) });
    }
    return rows;
}

/** 一段文本相对另一段的差异（直接给 UI 用的入口：折好、带行号） */
export function diffRowsOf(before: string, after: string, opts?: { context?: number; maxLines?: number }): DiffRow[] {
    return foldDiff(lineDiff(before, after), opts);
}

/** 展开某个空隙：把它覆盖的那些行换成 `line` 行 */
export function expandGap(rows: readonly DiffRow[], diff: readonly DiffLine[], id: string): DiffRow[] {
    const target = rows.find((row) => row.kind === 'gap' && row.id === id);
    if (target === undefined || target.kind !== 'gap') return [...rows];
    const numbered = numberDiff(diff);
    const filled: DiffRow[] = [];
    for (let index = target.fromIdx; index <= target.toIdx; index += 1) {
        const line = numbered[index];
        if (line !== undefined) filled.push({ kind: 'line', line });
    }
    return rows.flatMap((row) => (row.kind === 'gap' && row.id === id ? filled : [row]));
}
