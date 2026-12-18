// code-diff.ts —— 行级 diff（LCS）+ 折成「改动块」。纯函数，不碰 DOM。
//
// ── 出处 ──
//   这两个函数不是我这次现写的：diy1 的上下文试验场早就做过一遍，见
//   `apps/diy-app/src/shared/line-diff.ts` 与 `shared/context/diff-view.ts`
//   （用户 2026-12-10：「即实际的 history 消息的比较，这个以前做过，你搜一下」）。
//   那边是 Solid 的 renderer，这边是 React 的包 —— 纯函数部分原样搬过来，改成仓库风格。
//
// ── 代价 ──
//   「下次请求」/「模型请求详情」两份文本都可能有几万行（1.6MB 请求体排成 YAML 形状 ~3 万行）：
//   原来的朴素 O(n×m) DP 在那里要 (3 万)²×4B ≈ 3.8GB 的 Int32Array → 浏览器分配失败或卡死
//   （2026-12-17 用户：「下次请求 view 让系统卡死黑屏」）。所以先剥公共前缀 / 后缀（典型
//   「下一步只是尾部多几条消息」—— 中间段小到可以照旧 LCS），中间段再设格子上限，超了
//   就用粗 diff（中间整体 `-` 后 `+`）；单张 DP 表 ≤ 16MB。
//   真要大文本/实时，再往后是：换线性空间 Myers → Worker。

export interface DiffLine {
    /** `' '` 原文 / `'-'` 删除 / `'+'` 新增 */
    readonly t: ' ' | '-' | '+';
    readonly s: string;
}

/** 中间段做完整 LCS 的格子数上限（4e6 → Int32Array ≤ 16MB） */
const MAX_LCS_CELLS = 4_000_000;

/** 朴素 LCS 行 diff（先剥公共前缀 / 后缀；中间段过大时退化为整段替换） */
export function lineDiff(before: string, after: string): DiffLine[] {
    const a = before.split('\n');
    const b = after.split('\n');
    // 公共前缀 / 后缀：典型的两份请求只差尾部几条消息
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
    let endA = a.length - 1;
    let endB = b.length - 1;
    while (endA >= start && endB >= start && a[endA] === b[endB]) {
        endA -= 1;
        endB -= 1;
    }
    const midA = a.slice(start, endA + 1);
    const midB = b.slice(start, endB + 1);
    const out: DiffLine[] = [];
    for (let k = 0; k < start; k += 1) out.push({ t: ' ', s: a[k]! });

    const n = midA.length;
    const m = midB.length;
    if (n > 0 && m > 0 && n * m <= MAX_LCS_CELLS) {
        const width = m + 1;
        const dp = new Int32Array((n + 1) * width);
        for (let i = n - 1; i >= 0; i -= 1) {
            for (let j = m - 1; j >= 0; j -= 1) {
                dp[i * width + j] =
                    midA[i] === midB[j]
                        ? dp[(i + 1) * width + j + 1]! + 1
                        : Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
            }
        }
        let i = 0;
        let j = 0;
        while (i < n && j < m) {
            if (midA[i] === midB[j]) {
                out.push({ t: ' ', s: midA[i]! });
                i += 1;
                j += 1;
            } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
                out.push({ t: '-', s: midA[i]! });
                i += 1;
            } else {
                out.push({ t: '+', s: midB[j]! });
                j += 1;
            }
        }
        while (i < n) {
            out.push({ t: '-', s: midA[i]! });
            i += 1;
        }
        while (j < m) {
            out.push({ t: '+', s: midB[j]! });
            j += 1;
        }
    } else {
        // 中间段太大（或只有一侧有内容）：粗 diff —— 旧全部 `-`，新全部 `+`
        for (const line of midA) out.push({ t: '-', s: line });
        for (const line of midB) out.push({ t: '+', s: line });
    }

    for (let k = endA + 1; k < a.length; k += 1) out.push({ t: ' ', s: a[k]! });
    return out;
}

/** 一行 diff 配上旧/新两侧行号（`null` = 这一侧没有这一行） */
export interface NumberedDiffLine {
    /** 在平铺 diff 里的下标（折叠按行键）；`foldDiff` 产出的行带着它 */
    readonly idx: number;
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
    return diff.map((line, idx) => {
        const oldN = line.t === '+' ? null : (oldNo += 1);
        const newN = line.t === '-' ? null : (newNo += 1);
        return { idx, t: line.t, s: line.s, oldNo: oldN, newNo: newN };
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
