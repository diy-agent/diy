// code-lines.ts —— 按 YAML 缩进层级折叠的纯函数（2 空格 = 1 级）。
//
// 2026-12-18 换 CodeMirror 6 之后，行渲染 / 折叠状态 / diff 都交给编辑器；
// 这里只保留「展开 N 层」需要的最纯计算：缩进层次 → 该折起哪些行、折到哪一行。

/** 缩进层次（2 空格 = 1 级；制表符算 1 级；不做美化） */
export function lineDepthOf(line: string): number {
    const match = /^[ \t]*/.exec(line);
    const head = match?.[0] ?? '';
    let depth = 0;
    for (const char of head) depth += char === '\t' ? 1 : 0.5;
    return Math.floor(depth);
}

export interface FoldStop {
    /** 折叠起点行（0 起） */
    readonly index: number;
    /** 这棵子树最后一个更深缩进行（0 起；中间空行不算子行） */
    readonly lastChildIndex: number;
}

/**
 * 展开到第 `level` 层时要折起的最外层折叠点。
 *
 * `level` = 最多可见的缩进层次（0 = 只露顶层键）；只取最外层折叠点（避免嵌套范围重叠），
 * 折叠后被盖住的子行不再单独产出。`level` 大于等于最大层次时返回 `[]`（全展开）。
 */
export function topFoldStopsOfLines(lines: readonly string[], level: number): FoldStop[] {
    const depths = lines.map((line) => (line.trim() === '' ? -1 : lineDepthOf(line)));
    const stops: FoldStop[] = [];
    let coveredDepth: number | undefined;
    for (let index = 0; index < lines.length; index += 1) {
        const depth = depths[index]!;
        if (depth < 0) continue;
        if (coveredDepth !== undefined) {
            if (depth > coveredDepth) continue;
            coveredDepth = undefined;
        }
        if (depth < level) continue;
        let lastChildIndex = -1;
        for (let next = index + 1; next < depths.length; next += 1) {
            const nextDepth = depths[next]!;
            if (nextDepth < 0) continue;
            if (nextDepth <= depth) break;
            lastChildIndex = next;
        }
        if (lastChildIndex < 0) continue;
        stops.push({ index, lastChildIndex });
        coveredDepth = depth;
    }
    return stops;
}
