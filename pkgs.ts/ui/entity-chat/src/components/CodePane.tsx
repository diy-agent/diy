// CodePane —— 「编辑器质感」的只读正文（u44）+ 左右并排 diff（u46）。
//
// 用户 2026-12-10：「这些本质是 yaml，请用 yaml 编辑器格式化……我需要观测文本内容，
// 需要编辑器的质量，能否达到类似 vscode diff 的效果？即实际的 history 消息的比较」。
//
// 三条硬约定（都是「观测」这个用途带来的）：
//   1. **不改写原文** —— 行模型只加元信息（层级 / 可折叠 / 键还是值），文本一个字不动。
//      「实际发出去的东西」被排版美化过，观测就不诚实了。
//   2. **不折行** —— 长行靠横向滚动看，折行会把 YAML 的层级关系毁掉（一行变三行，缩进全乱）。
//   3. **行号 + 缩进导轨 + 折叠** —— 这三样才是「编辑器质感」的实质，不是配色。
//   4. **缩进是真空格，行号不进文本流** —— 这屏的用途之一是「拷出去对照」：
//      缩进用 `padding-left` 补的话一复制就全丢（实测粘出来 `help:` 与 `about:` 平级），
//      行号若在文本流里，复制会掺出空行。所以行号 / 折叠标绝对定位 + `select-none`。

import { ChevronDown, ChevronRight } from 'lucide-react';
import * as React from 'react';

import {
    codeLinesOf,
    defaultCollapsedOfLines,
    hiddenCountOf,
    lineFoldViewOf,
    visibleLines,
    type CodeLine,
} from '../lib/code-lines';
import { foldDiff, lineDiff, numberDiff } from '../lib/code-diff';

/** 一行文本按「键: 值」拆开上色；拆不出来就整行按值色 */
function LineText({ line }: { line: CodeLine }): React.JSX.Element {
    if (line.kind === 'comment') {
        return <span className="text-muted-foreground italic">{line.text}</span>;
    }
    if (line.kind !== 'key') return <span className="text-foreground">{line.text}</span>;
    const index = line.text.indexOf(':');
    if (index < 0) return <span className="text-foreground">{line.text}</span>;
    return (
        <>
            <span className="font-medium text-primary">{line.text.slice(0, index + 1)}</span>
            <span className="text-foreground">{line.text.slice(index + 1)}</span>
        </>
    );
}

/**
 * 只读代码/文本面板：行号 + 缩进导轨 + 可折叠 + 不折行横向滚动。
 *
 * @param text 原文（`''` / undefined 时显示 `empty`，不装作「这里什么都没有」）
 * @param height 可视高度类（默认 28rem；调用方按位置给大一点/小一点）
 */
export function CodePane({
    text,
    empty,
    height = 'max-h-112',
    foldLevel,
}: {
    text?: string | undefined;
    empty: string;
    height?: string;
    /** 展开到第几层（0 = 只露顶层）；只折起更深层，仍可逐行点折叠标展开；缺省 = 不预折叠 */
    foldLevel?: number | undefined;
}): React.JSX.Element {
    const lines = React.useMemo(() => codeLinesOf(text ?? ''), [text]);
    const [collapsed, setCollapsed] = React.useState<ReadonlySet<number>>(() => new Set());
    // 层级 / 文本变了：重设默认折叠集（不删行，可逐行再点开）
    React.useEffect(() => {
        if (foldLevel === undefined) {
            setCollapsed(new Set());
            return;
        }
        const maxDepth = lines.reduce((max, line) => Math.max(max, line.depth), 0);
        if (foldLevel >= maxDepth) {
            setCollapsed(new Set());
            return;
        }
        const next = new Set<number>();
        for (const line of lines) {
            if (line.foldable && line.depth >= foldLevel) next.add(line.no);
        }
        setCollapsed(next);
    }, [lines, foldLevel]);
    const visible = React.useMemo(() => visibleLines(lines, collapsed), [lines, collapsed]);

    if (text === undefined || text === '') {
        return <div className="py-1 text-xs text-muted-foreground">{empty}</div>;
    }

    const toggle = (no: number): void => {
        setCollapsed((current) => {
            const next = new Set(current);
            if (next.has(no)) next.delete(no);
            else next.add(no);
            return next;
        });
    };

    return (
        <div className={`${height} overflow-auto rounded-md border border-border/60 bg-background`}>
            <div className="w-max min-w-full py-1 font-mono text-xs leading-5">
                {visible.map((line) => (
                    // 行号与折叠标**绝对定位**：它们不进文本流，所以「选中复制」时
                    // 粘出来的就是原文（带缩进），不会掺空行也不会丢结构。
                    <div key={line.no} className="relative pl-12 hover:bg-accent/40">
                        <span className="absolute left-0 top-0 w-10 select-none pr-2 text-right tabular-nums text-muted-foreground/60">
                            {line.no}
                        </span>
                        <span className="absolute left-10 top-0 w-2 select-none text-center">
                            {line.foldable ? (
                                <button
                                    type="button"
                                    onClick={() => toggle(line.no)}
                                    title={collapsed.has(line.no) ? '展开' : '折叠'}
                                    className="text-muted-foreground hover:text-foreground"
                                >
                                    {collapsed.has(line.no) ? (
                                        <span className="tabular-nums">{`+${String(hiddenCountOf(lines, line))}`}</span>
                                    ) : (
                                        <ChevronDown className="inline size-3" />
                                    )}
                                </button>
                            ) : null}
                        </span>
                        <span className="whitespace-pre">
                            <LineText line={line} />
                        </span>
                    </div>
                ))}
            </div>
        </div>
    );
}

/** diff 两侧的一个单元格（折叠标 + 行号 + 内容 + ± 底色） */
interface CellFold {
    collapsed: boolean;
    hidden: number;
    onToggle: () => void;
}

function DiffCell({
    no,
    text,
    tone,
    fold,
}: {
    no: number | null;
    text: string | null;
    tone: 'same' | 'add' | 'del' | 'empty';
    fold?: CellFold | undefined;
}): React.JSX.Element {
    const bg =
        tone === 'add' ? 'bg-primary/10' : tone === 'del' ? 'bg-destructive/10' : tone === 'empty' ? 'bg-muted/40' : '';
    const fg = tone === 'add' ? 'text-foreground' : tone === 'del' ? 'text-destructive' : 'text-foreground';
    return (
        <div className={`flex w-full min-w-0 items-baseline ${bg}`}>
            <span className="w-5 shrink-0 select-none text-center">
                {fold === undefined ? null : (
                    <button
                        type="button"
                        onClick={fold.onToggle}
                        title={fold.collapsed ? '展开' : '折叠'}
                        className="text-muted-foreground hover:text-foreground"
                    >
                        {fold.collapsed ? (
                            <span className="tabular-nums">{`+${String(fold.hidden)}`}</span>
                        ) : (
                            <ChevronDown className="inline size-3" />
                        )}
                    </button>
                )}
            </span>
            <span className="w-9 shrink-0 select-none pr-1 text-right tabular-nums text-muted-foreground/60">
                {no ?? ''}
            </span>
            {/* 超长行**折行**而不是撑宽列：否则一行的 1200 字会把右列推到屏幕外很远处
                （YAML 里的长段说明 / 长 URL 很常见）。两列各占一半，行号仍只在首行。 */}
            <span className={`min-w-0 whitespace-pre-wrap break-words pr-2 ${fg}`}>{text ?? ''}</span>
        </div>
    );
}

/**
 * 左右并排 diff（VS Code 的并排视图）：行号、`-`/`+` 底色、未改动的空隙折成一行可展开。
 *
 * 为什么并排而不是统一 diff：用户要看的是「这条历史消息**被改成了什么**」，
 * 并排能让同一处改动两边同时停在同一行；统一 diff 要来回扫 `+`/`-` 配对。
 */
export function SideBySideDiff({
    before,
    after,
    height = 'max-h-112',
    foldLevel,
}: {
    before: string;
    after: string;
    height?: string;
    /** 展开到第几层（0 = 只露顶层）；只折起更深层，仍可逐行点折叠标展开；缺省 = 不做层次折叠 */
    foldLevel?: number | undefined;
}): React.JSX.Element {
    const diff = React.useMemo(() => lineDiff(before, after), [before, after]);
    const numbered = React.useMemo(() => numberDiff(diff), [diff]);
    const folded = React.useMemo(() => foldDiff(diff), [diff]);
    /** 已展开的 gap id（点开 = 加进来；再点一次 = 折叠回去） */
    const [expanded, setExpanded] = React.useState<ReadonlySet<string>>(() => new Set());
    /** 被折叠的 diff 行下标（折叠不删行：行还在数量里，只是子孙不显示，可逐行点开） */
    const [collapsed, setCollapsed] = React.useState<ReadonlySet<number>>(() => new Set());
    const lineTexts = React.useMemo(() => numbered.map((line) => line.s), [numbered]);
    // 换了一对文本就重置（否则会拿着上一对的展开状态）
    React.useEffect(() => setExpanded(new Set()), [before, after]);
    // 换了一对文本或改了层次：按新层次重设默认折叠集（层次 N = 折起深度 ≥ N 的可折叠行）
    React.useEffect(() => {
        setCollapsed(foldLevel === undefined ? new Set() : defaultCollapsedOfLines(lineTexts, foldLevel));
    }, [lineTexts, foldLevel]);

    const view = React.useMemo(
        () => (foldLevel === undefined ? undefined : lineFoldViewOf(lineTexts, collapsed)),
        [lineTexts, collapsed, foldLevel],
    );
    const hide = (index: number): boolean => view?.hidden[index] === true;

    const changed = diff.filter((line) => line.t !== ' ').length;
    if (changed === 0) {
        return <div className="py-1 text-xs text-muted-foreground">两侧文本逐行相同（没有实质变化）。</div>;
    }

    const toggle = (id: string): void => {
        setExpanded((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };
    const toggleFold = (index: number): void => {
        setCollapsed((current) => {
            const next = new Set(current);
            if (next.has(index)) next.delete(index);
            else next.add(index);
            return next;
        });
    };
    const foldOf = (index: number): CellFold | undefined => {
        if (view === undefined || view.foldable[index] !== true) return undefined;
        return {
            collapsed: collapsed.has(index),
            hidden: view.hiddenCount[index] ?? 0,
            onToggle: () => toggleFold(index),
        };
    };

    const rows: React.ReactNode[] = [];
    folded.forEach((row) => {
        if (row.kind === 'gap') {
            let visibleCount = 0;
            for (let index = row.fromIdx; index <= row.toIdx; index += 1) {
                if (!hide(index)) visibleCount += 1;
            }
            if (visibleCount === 0) return;
            const open = expanded.has(row.id);
            rows.push(
                <button
                    key={`gap-${row.id}`}
                    type="button"
                    onClick={() => toggle(row.id)}
                    className="col-span-2 w-full bg-muted/50 px-2 py-0.5 text-left text-muted-foreground hover:bg-accent"
                >
                    {open ? '▾' : '⋯'} {String(visibleCount)} 行未变
                    {row.truncated === true
                        ? '（后面的太长，没全列）'
                        : open
                          ? '（点此折叠）'
                          : '（点开）'}
                </button>,
            );
            if (!open) return;
            // 展开的未变行放进一个**限高内滚框**（而不是把后面所有行推下去）：
            // 不然像「657 行未变（点开）」这种会把下面的变更行推出屏幕 —— 用户以为 diff 没了。
            const body: React.ReactNode[] = [];
            for (let index = row.fromIdx; index <= row.toIdx; index += 1) {
                if (hide(index)) continue;
                const line = numbered[index];
                if (line === undefined) continue;
                const fold = foldOf(index);
                body.push(
                    <React.Fragment key={`expanded-${row.id}-${String(index)}`}>
                        <DiffCell
                            no={line.oldNo}
                            text={line.t === '+' ? null : line.s}
                            tone={line.t === '-' ? 'del' : line.t === '+' ? 'empty' : 'same'}
                            fold={line.t === '+' ? undefined : fold}
                        />
                        <DiffCell
                            no={line.newNo}
                            text={line.t === '-' ? null : line.s}
                            tone={line.t === '+' ? 'add' : line.t === '-' ? 'empty' : 'same'}
                            fold={line.t === '-' ? undefined : fold}
                        />
                    </React.Fragment>,
                );
            }
            rows.push(
                <div
                    key={`expanded-${row.id}`}
                    className="col-span-2 max-h-64 overflow-auto border-y border-border/60"
                >
                    <div className="grid w-full min-w-0 grid-cols-2 divide-x divide-border/60">{body}</div>
                </div>,
            );
            return;
        }
        const index = row.line.idx;
        if (hide(index)) return;
        const fold = foldOf(index);
        rows.push(
            <React.Fragment key={`row-${String(row.line.oldNo ?? '')}-${String(row.line.newNo ?? '')}-${row.line.t}`}>
                <DiffCell
                    no={row.line.oldNo}
                    text={row.line.t === '+' ? null : row.line.s}
                    tone={row.line.t === '-' ? 'del' : row.line.t === '+' ? 'empty' : 'same'}
                    fold={row.line.t === '+' ? undefined : fold}
                />
                <DiffCell
                    no={row.line.newNo}
                    text={row.line.t === '-' ? null : row.line.s}
                    tone={row.line.t === '+' ? 'add' : row.line.t === '-' ? 'empty' : 'same'}
                    fold={row.line.t === '-' ? undefined : fold}
                />
            </React.Fragment>,
        );
    });

    if (rows.length === 0) {
        return (
            <div className="py-1 text-xs text-muted-foreground">
                当前展开层级把改动都折叠了（调高右上角「展开」层级即可看见）。
            </div>
        );
    }

    return (
        <div
            className={`${height} overflow-auto rounded-md border border-border/60 bg-background font-mono text-xs leading-5`}
        >
            <div className="grid w-full min-w-0 grid-cols-2 divide-x divide-border/60">{rows}</div>
        </div>
    );
}

/** 折叠三角（给「整块内容要不要展开」这类外层折叠用） */
export function FoldHeader({
    open,
    onToggle,
    children,
}: {
    open: boolean;
    onToggle: () => void;
    children: React.ReactNode;
}): React.JSX.Element {
    return (
        <button
            type="button"
            onClick={onToggle}
            className="flex items-center gap-1 text-xs text-primary hover:underline"
        >
            {open ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
            {children}
        </button>
    );
}
