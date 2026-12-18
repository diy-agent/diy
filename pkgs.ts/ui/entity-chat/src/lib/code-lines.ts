// code-lines.ts —— 文本 → **行模型**（给「编辑器质感」的展示用）。
//
// ── 为什么要有它（用户 2026-12-10）──
//   「这些本质是 yaml，请用 yaml 编辑器格式化……我需要观测文本内容，需要编辑器的质量」
//   原来正文是一坨 `<pre>` 原文：44KB 的 system 铺进去看不出层级，也找不到「哪一节是哪个键」。
//   但我们要的**不是**重新排版 —— 把模型真正收到的文本改写一遍，观测就不诚实了
//   （用户要看的是「实际发了什么」）。所以这里只做一件小事：**逐行加元信息**
//   （缩进层级 / 是否可折叠 / 这一行是键还是值还是注释），原文一个字不动。
//
// ── 为什么不用 js-yaml 解析 ──
//   两件事：① 要解析的那段不一定是完整 YAML（历史老消息 / 工具输出 / 原文 JSON 都在这一屏），
//   整篇 parse 会抛；② 解析再序列化会重排键序、改引号风格 —— 那就不是「实际发出去的文本」了。
//   行首结构推导对「观测」这个用途足够了，而且永远不会因为格式怪一点就整段报错。

/** 一行的分类（只影响配色，不影响内容） */
export type CodeLineKind = 'key' | 'value' | 'comment' | 'blank' | 'prose';

export interface CodeLine {
    /** 1 起的行号（展示用；也是折叠/展开的键） */
    readonly no: number;
    /** 缩进层级（2 空格 = 1 级，制表符算 1 级；取整，不做美化） */
    readonly depth: number;
    /**
     * **原行**（含前导空白）。
     *
     * 为什么保留缩进而不是 strip 掉再靠 CSS 补：缩进就是 YAML 的结构，
     * 用 `padding-left` 补的话**一复制就全丢**（实测：粘出来的 `help:` 与 `about:` 平级），
     * 而这一屏的用途恰恰是「把它拷出去对照」。空格是真字符，复制走得了。
     */
    readonly text: string;
    readonly kind: CodeLineKind;
    /** 能折叠：后面还有更深缩进的行 */
    readonly foldable: boolean;
}

/** `key:` / `- key:` / `"quoted key":` —— YAML 里最像「键」的几种行首 */
const KEY_RE = /^\s*(-\s+)?("[^"]*"|'[^']*'|[\w.$/-]+)\s*:(\s|$)/;

/** 缩进层次（2 空格 = 1 级；制表符算 1 级）；与 codeLinesOf 同一口径 */
export function depthOf(line: string): number {
    const match = /^[ \t]*/.exec(line);
    const head = match?.[0] ?? '';
    let depth = 0;
    for (const char of head) depth += char === '\t' ? 1 : 0.5;
    return Math.floor(depth);
}

function kindOf(line: string): CodeLineKind {
    const trimmed = line.trim();
    if (trimmed === '') return 'blank';
    if (trimmed.startsWith('#')) return 'comment';
    if (KEY_RE.test(line)) return 'key';
    // 一层里的「- 值」或普通文本：都当值/prose，配色一样，分开只为以后能扩展
    if (/^\s*-(\s|$)/.test(line)) return 'value';
    return 'prose';
}

/**
 * 文本 → 行。**不重排、不转义、不丢行**（末尾换行不额外造一行空行）。
 *
 * 折叠判定看「下一行比这一行更深」—— 空行不参与（空行后面接缩进内容不算这一行有子级）。
 */
export function codeLinesOf(text: string): CodeLine[] {
    const raw = text === '' ? [] : text.replace(/\r\n/g, '\n').split('\n');
    const lines: CodeLine[] = raw.map((line, index) => ({
        no: index + 1,
        depth: depthOf(line),
        text: line,
        kind: kindOf(line),
        foldable: false,
    }));
    for (let index = 0; index < lines.length; index += 1) {
        const current = lines[index]!;
        const next = lines[index + 1];
        if (current.kind === 'blank' || next === undefined || next.kind === 'blank') continue;
        if (next.depth > current.depth) {
            lines[index] = { ...current, foldable: true };
        }
    }
    return lines;
}

/**
 * 折叠后仍要显示的行（`collapsed` 是「被折起来的那些行号」）。
 *
 * 规则：某行被折叠后，它后面**所有更深的行**都跟着藏起来，直到回到同级或更浅。
 */
export function visibleLines(lines: readonly CodeLine[], collapsed: ReadonlySet<number>): CodeLine[] {
    const out: CodeLine[] = [];
    let hiddenDepth: number | undefined;
    for (const line of lines) {
        if (hiddenDepth !== undefined) {
            if (line.kind === 'blank' || line.depth > hiddenDepth) continue;
            hiddenDepth = undefined;
        }
        out.push(line);
        if (collapsed.has(line.no) && line.foldable) hiddenDepth = line.depth;
    }
    return out;
}

/** 被折起来的行数（折叠标上显示 `+N`，不然人不知道藏了多少） */
export function hiddenCountOf(lines: readonly CodeLine[], line: CodeLine): number {
    if (!line.foldable) return 0;
    const index = lines.findIndex((item) => item.no === line.no);
    if (index < 0) return 0;
    let count = 0;
    for (let next = index + 1; next < lines.length; next += 1) {
        const item = lines[next]!;
        if (item.kind === 'blank') continue;
        if (item.depth <= line.depth) break;
        count += 1;
    }
    return count;
}

// ── 原始文本行数组上的层次折叠（并排 diff 用：diff 行没有 CodeLine 包装）──
//
// 与 CodePane 同一套语义：选「展开到第 level 层」只把更深层**折叠**（可单独点开某行），
// 不从文本里删行 —— 折叠行自己带 `+N` 折叠标，点它就展开这一棵子树。

export interface LineFoldView {
    /** 每行缩进层次（空行为 -1） */
    readonly depths: number[];
    /** 每行能否折叠（后面紧跟的非空行更深） */
    readonly foldable: boolean[];
    /** 被祖先折叠隐藏的行 */
    readonly hidden: boolean[];
    /** 这一行折叠后藏起来的非空子行数 */
    readonly hiddenCount: number[];
}

function lineDepths(lines: readonly string[]): number[] {
    return lines.map((line) => (line.trim() === '' ? -1 : depthOf(line)));
}

function foldableOf(depths: readonly number[]): boolean[] {
    return depths.map((depth, index) => {
        if (depth < 0) return false;
        for (let next = index + 1; next < depths.length; next += 1) {
            const nextDepth = depths[next]!;
            if (nextDepth < 0) continue;
            return nextDepth > depth;
        }
        return false;
    });
}

/** 展开到 `level` 层时的默认折叠集：层次 ≥ level 的可折叠行折起（level ≥ 最大层次 = 全展开） */
export function defaultCollapsedOfLines(lines: readonly string[], level: number): ReadonlySet<number> {
    const depths = lineDepths(lines);
    const maxDepth = depths.reduce((max, depth) => Math.max(max, depth), 0);
    if (level >= maxDepth) return new Set();
    const foldable = foldableOf(depths);
    const collapsed = new Set<number>();
    foldable.forEach((canFold, index) => {
        if (canFold && depths[index]! >= level) collapsed.add(index);
    });
    return collapsed;
}

/** 给定折叠集，算每行的可见性 / 可折叠性 / 折叠后藏了多少行 */
export function lineFoldViewOf(lines: readonly string[], collapsed: ReadonlySet<number>): LineFoldView {
    const depths = lineDepths(lines);
    const foldable = foldableOf(depths);
    const hidden = Array.from({ length: lines.length }, () => false);
    const hiddenCount = Array.from({ length: lines.length }, () => 0);
    let hiddenDepth: number | undefined;
    for (let index = 0; index < lines.length; index += 1) {
        const depth = depths[index]!;
        if (hiddenDepth !== undefined) {
            if (depth < 0 || depth > hiddenDepth) {
                hidden[index] = true;
                continue;
            }
            hiddenDepth = undefined;
        }
        if (!collapsed.has(index) || !foldable[index]) continue;
        hiddenDepth = depth;
        let count = 0;
        for (let next = index + 1; next < lines.length; next += 1) {
            const nextDepth = depths[next]!;
            if (nextDepth < 0) continue;
            if (nextDepth <= depth) break;
            count += 1;
        }
        hiddenCount[index] = count;
    }
    return { depths, foldable, hidden, hiddenCount };
}
