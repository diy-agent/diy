// CodePane —— CodeMirror 6 只读编辑器（单栏）+ 并排 diff（MergeView）。
//
// 2026-12-18 用户：「太慢了，已经卡了，需要换个，先换 CodeMirror 6 试试」——
// 原来自己写行模型 + 全量 DOM 行渲染，几万行的请求体 YAML 会把页面拖死；
// 现在交给 CodeMirror 6（视口虚拟化 + 原生行号 / 折叠 / YAML 高亮 / diff 对齐）。
//
// 保留的行为：
//   1. 只读、不改写原文（复制出去的仍是原文本，行号/折叠标不进选区）；
//   2. 「展开 N/M」层级折叠：选层级 N = 折起深度 ≥ N 的可折叠行（只折叠、不删行），
//      每行折叠标可单独点开 / 收起；
//   3. 并排 diff 高亮变化行，未变长段折叠（点开）—— 由 MergeView 自带。

import { yaml } from '@codemirror/lang-yaml';
import { HighlightStyle, foldEffect, foldGutter, foldService, foldedRanges, syntaxHighlighting, unfoldEffect } from '@codemirror/language';
import { Chunk, MergeView, unifiedMergeView } from '@codemirror/merge';
import { search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, Text, type Extension, type StateEffect } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import * as React from 'react';

import { lineDepthOf, topFoldStopsOfLines } from '../lib/code-lines';

type FoldRange = { from: number; to: number };

/** 缩进折叠服务：一行后面紧跟的非空行更深，就能折（与「展开 N 层」同一套 2 空格口径） */
const indentFoldService = foldService.of((state, lineStart) => {
    const doc = state.doc;
    const line = doc.lineAt(lineStart);
    if (line.text.trim() === '') return null;
    const depth = lineDepthOf(line.text);
    let lastTo = -1;
    let found = false;
    for (let no = line.number + 1; no <= doc.lines; no += 1) {
        const next = doc.line(no);
        if (next.text.trim() === '') continue;
        const nextDepth = lineDepthOf(next.text);
        if (!found) {
            if (nextDepth <= depth) return null;
            found = true;
        } else if (nextDepth <= depth) {
            break;
        }
        lastTo = next.to;
    }
    if (!found || lastTo <= line.to) return null;
    return { from: line.to, to: lastTo };
});

const cmPhrases = EditorState.phrases.of({
    '$ unchanged lines': '$ 行未变（点开）',
    'Fold line': '折叠',
    'Unfold line': '展开',
    'folded code': '已折叠',
    unfold: '展开',
    Find: '搜索',
    next: '下一个',
    previous: '上一个',
    all: '全选匹配',
    'match case': '区分大小写',
    regexp: '正则',
    'by word': '整词',
    close: '关闭',
    'current match': '当前匹配',
    'on line': '位于第',
});

/**
 * 语法配色走语义变量（`--cm-*`，见 entity-chat/styles.css 的 :root / :root.dark 两套），
 * **不用** CodeMirror 的 `defaultHighlightStyle`：那套颜色是按白底调的固定色值
 * （键 #00f / 数字 #116644 …），暗色主题下压在深底上几乎看不清（2026-12-20 用户报
 * 「模型请求编辑器颜色对比度太差」）。变量跟着主题换，不用重建编辑器。
 */
const cmHighlightStyle = HighlightStyle.define([
    { tag: [tags.definition(tags.propertyName), tags.propertyName], color: 'var(--cm-key)' },
    { tag: [tags.string, tags.attributeValue], color: 'var(--cm-string)' },
    { tag: [tags.number, tags.integer, tags.float], color: 'var(--cm-number)' },
    { tag: [tags.bool, tags.null, tags.keyword, tags.atom], color: 'var(--cm-bool)' },
    { tag: [tags.comment, tags.meta], color: 'var(--cm-comment)', fontStyle: 'italic' },
    { tag: [tags.content, tags.literal], color: 'var(--foreground)' },
]);

/** 主题明暗（ThemePicker 改 `<html class="dark">`）：基础主题的 &light / &dark 分支要跟着换 */
const themeLightDark = new Compartment();

function darkNow(): boolean {
    return typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
}

/** 跟着 `<html class="dark">` 切换当前视图的明暗 facet（不重建编辑器） */
function followDarkClass(view: EditorView): () => void {
    if (typeof MutationObserver === 'undefined') return () => undefined;
    const observer = new MutationObserver(() => {
        view.dispatch({ effects: themeLightDark.reconfigure(EditorView.darkTheme.of(darkNow())) });
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });
    return () => observer.disconnect();
}

const cmTheme = EditorView.theme({
    '&': {
        height: '100%',
        maxHeight: 'inherit',
        overflow: 'hidden',
        color: 'var(--foreground)',
        backgroundColor: 'var(--background)',
        fontSize: '12px',
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        lineHeight: '1.25rem',
        minHeight: '0',
    },
    '.cm-content': { padding: '4px 0' },
    '.cm-gutters': {
        backgroundColor: 'var(--background)',
        color: 'var(--muted-foreground)',
        border: 'none',
    },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 6px 0 4px', minWidth: '30px' },
    '.cm-foldGutter .cm-gutterElement': { padding: '0 2px', cursor: 'pointer' },
    // 搜索面板（Mod-f）：配色同样走语义变量 / --cm-*，暗色下不压白底
    '.cm-panels-top': {
        borderBottom: '1px solid var(--border)',
        backgroundColor: 'var(--background)',
        color: 'var(--foreground)',
    },
    '.cm-search': {
        padding: '4px 6px',
        fontSize: '12px',
    },
    '.cm-search .cm-textfield': {
        backgroundColor: 'var(--background)',
        color: 'var(--foreground)',
        border: '1px solid var(--border)',
        borderRadius: '4px',
        padding: '2px 6px',
        fontSize: '12px',
    },
    '.cm-search .cm-button': {
        backgroundColor: 'var(--muted)',
        backgroundImage: 'none',
        color: 'var(--foreground)',
        border: '1px solid var(--border)',
        borderRadius: '4px',
        padding: '2px 6px',
        fontSize: '12px',
    },
    '.cm-searchMatch': { backgroundColor: 'var(--cm-search-match)' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--cm-search-match-selected)' },
    '.cm-collapsedLines': {
        cursor: 'pointer',
        color: 'var(--muted-foreground)',
        backgroundColor: 'var(--muted)',
        padding: '0 4px',
    },
    // diff 配色（MergeView 默认是白底低饱和 rgba，暗色底上看不出哪行变了）：同样走变量
    '&.cm-merge-a .cm-changedLine, .cm-deletedChunk': { backgroundColor: 'var(--cm-diff-del-bg)' },
    '&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine': { backgroundColor: 'var(--cm-diff-add-bg)' },
    '&.cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter': { backgroundColor: 'var(--cm-diff-del-gutter)' },
    '&.cm-merge-b .cm-changedLineGutter': { backgroundColor: 'var(--cm-diff-add-gutter)' },
    '&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText': {
        backgroundImage: 'linear-gradient(var(--cm-diff-del-inline), var(--cm-diff-del-inline))',
    },
    '&.cm-merge-b .cm-changedText': {
        backgroundImage: 'linear-gradient(var(--cm-diff-add-inline), var(--cm-diff-add-inline))',
    },
});

/**
 * 变更概览（VS Code 滚动条上的彩色标记）：整份新文档里哪几行变了，
 * 不用滚到那儿也能看出分布。`top` / `height` 是 0~1 的纵向比例。
 */
export interface ChangeMark {
    top: number;
    height: number;
    kind: 'added' | 'deleted' | 'modified';
    /** 新文档里的行号（1 起）：点色块就滚到这一行 */
    line: number;
}

const EMPTY_MARKS: readonly ChangeMark[] = [];

/** 用与新文本同一套 diff 配置（timeout 300 / scanLimit 500）算变更概览 */
export function changeMarksOf(before: string, after: string): readonly ChangeMark[] {
    const a = Text.of(before.split('\n'));
    const b = Text.of(after.split('\n'));
    let chunks: readonly Chunk[];
    try {
        chunks = Chunk.build(a, b, { timeout: 300, scanLimit: 500 });
    } catch {
        return EMPTY_MARKS;
    }
    const total = Math.max(1, b.lines);
    const lineOf = (pos: number): number => b.lineAt(Math.max(0, Math.min(pos, b.length))).number;
    const marks: ChangeMark[] = [];
    for (const chunk of chunks) {
        const fromLine = lineOf(chunk.fromB);
        const toLine = chunk.toB > chunk.fromB ? lineOf(chunk.endB) : fromLine;
        const added = chunk.fromA === chunk.toA;
        const deleted = chunk.fromB === chunk.toB;
        marks.push({
            top: ((fromLine - 1) / total) * 100,
            height: Math.max(0.6, ((toLine - fromLine + 1) / total) * 100),
            kind: added ? 'added' : deleted ? 'deleted' : 'modified',
            line: fromLine,
        });
    }
    return marks;
}

const MARK_CLASS: Record<ChangeMark['kind'], string> = {
    added: 'bg-emerald-500/80',
    deleted: 'bg-red-500/80',
    modified: 'bg-amber-500/80',
};

const MARK_LABEL: Record<ChangeMark['kind'], string> = {
    added: '新增',
    deleted: '删除',
    modified: '修改',
};

/** 右侧窄条：把变更位置按文档比例画成色块，点一下滚到那儿 */
function ChangeOverview({
    marks,
    onJump,
}: {
    marks: readonly ChangeMark[];
    onJump: (line: number) => void;
}): React.JSX.Element | null {
    if (marks.length === 0) return null;
    return (
        <div
            data-cm-overview
            className="pointer-events-none absolute inset-y-0 right-0 z-20 w-2"
            aria-label="变更概览"
        >
            {marks.map((mark, index) => (
                <button
                    key={`${String(mark.line)}-${String(index)}`}
                    type="button"
                    title={`${MARK_LABEL[mark.kind]}（第 ${String(mark.line)} 行）· 点击滚到此处`}
                    onClick={() => onJump(mark.line)}
                    className={`pointer-events-auto absolute right-0 w-2 rounded-sm ${MARK_CLASS[mark.kind]}`}
                    style={{ top: `${String(mark.top)}%`, height: `${String(mark.height)}%` }}
                />
            ))}
        </div>
    );
}

function baseExtensions(yamlMode: boolean): Extension[] {
    return [
        lineNumbers(),
        foldGutter(),
        indentFoldService,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        // editable=false 会把 contenteditable 拿掉，但内容区默认又没有 tabindex —— 浏览器里
        // 点不进去、也拿不到焦点，CM 的 keymap（Cmd+F 开搜索面板）就成了摆设（Playwright 实测）。
        EditorView.contentAttributes.of({ tabindex: '0' }),
        ...(yamlMode ? [yaml()] : []),
        syntaxHighlighting(cmHighlightStyle, { fallback: true }),
        themeLightDark.of(EditorView.darkTheme.of(darkNow())),
        cmPhrases,
        cmTheme,
        // 文档内搜索（Cmd+F）：CodeMirror 视口只渲染可见行，浏览器原生查找只能搜到 DOM 里
        // 那几行；开 CM 自带 search 面板搜整份文档（命中不在视口时会滚过去）。
        search({ top: true }),
        keymap.of(searchKeymap),
    ];
}

/** 按 `level` 重设折叠：先全展开，再把深度 ≥ level 的最外层可折叠行折起 */
function applyFoldLevel(view: EditorView, level: number | undefined): void {
    const effects: StateEffect<FoldRange>[] = [];
    const folded = foldedRanges(view.state);
    if (folded.size > 0) {
        folded.between(0, view.state.doc.length, (from, to) => {
            effects.push(unfoldEffect.of({ from, to }));
        });
    }
    if (level !== undefined) {
        const doc = view.state.doc;
        const stops = topFoldStopsOfLines(doc.toString().split('\n'), level);
        for (const stop of stops) {
            const startLine = doc.line(stop.index + 1);
            const endLine = doc.line(stop.lastChildIndex + 1);
            if (startLine.to < endLine.to) effects.push(foldEffect.of({ from: startLine.to, to: endLine.to }));
        }
    }
    if (effects.length > 0) view.dispatch({ effects });
}

/** 只读文本面板（CodeMirror 6）：行号 + 折叠标 + 横向滚动（不折行） */
export function CodePane({
    text,
    empty,
    height = 'max-h-112',
    foldLevel,
    yaml: yamlMode = false,
}: {
    text?: string | undefined;
    empty: string;
    height?: string;
    /** 展开到第几层（0 = 只露顶层）；只折起更深层，仍可逐行点折叠标展开；缺省 = 不预折叠 */
    foldLevel?: number | undefined;
    yaml?: boolean;
}): React.JSX.Element {
    const host = React.useRef<HTMLDivElement | null>(null);
    const viewRef = React.useRef<EditorView | null>(null);
    const value = text ?? '';
    const valueRef = React.useRef(value);
    // 渲染期不写 ref（React Compiler 规则）：effect 在下面的建视图 effect 之前跑
    React.useEffect(() => {
        valueRef.current = value;
    }, [value]);
    const hasText = text !== undefined && text !== '';

    // 视图只建一次（文本 / 层级变化走 dispatch，避免每次重渲染重建编辑器）
    React.useEffect(() => {
        if (!hasText) return;
        const parent = host.current;
        if (parent === null) return;
        const view = new EditorView({
            state: EditorState.create({ doc: valueRef.current, extensions: baseExtensions(yamlMode) }),
            parent,
        });
        viewRef.current = view;
        const stopDark = followDarkClass(view);
        return () => {
            stopDark();
            viewRef.current = null;
            view.destroy();
        };
    }, [hasText, yamlMode]);

    React.useEffect(() => {
        const view = viewRef.current;
        if (view === null) return;
        if (view.state.doc.toString() !== value) {
            view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
        }
    }, [value]);

    React.useEffect(() => {
        const view = viewRef.current;
        if (view !== null) applyFoldLevel(view, foldLevel);
    }, [foldLevel, value, hasText, yamlMode]);

    if (!hasText) {
        return <div className="py-1 text-xs text-muted-foreground">{empty}</div>;
    }
    return (
        <div
            data-cm-pane="single"
            className={`flex min-h-0 flex-col overflow-hidden rounded-md border border-border/60 bg-background ${height}`}
        >
            <div ref={host} className={`h-full w-full min-h-0 flex-1 ${height}`} />
        </div>
    );
}

/**
 * 左右并排 diff（CodeMirror MergeView）：行号、变化行高亮、未变长段折叠。
 *
 * 只读展示：不做 accept/reject（观测不是编辑）。折叠未变行由 `collapseUnchanged` 负责，
 * 折起来的段落显示「N 行未变（点开）」。
 */
export function SideBySideDiff({
    before,
    after,
    height = 'max-h-112',
    foldLevel,
    yaml: yamlMode = false,
    rightOnly = false,
    collapseUnchanged = true,
}: {
    before: string;
    after: string;
    height?: string;
    /** 展开到第几层（0 = 只露顶层）；只折起更深层，仍可逐行点折叠标展开；缺省 = 不做层次折叠 */
    foldLevel?: number | undefined;
    yaml?: boolean;
    /** 只看右侧新内容（全宽，保留 diff 高亮），不显示左栏 */
    rightOnly?: boolean;
    /**
     * 折叠未变长段（缺省 true）。**下次请求**这类「看下一次请求的上下文全文」的视图要关掉：
     * 折叠只剩那几行新增时，人看到的是一段没头没尾的片段（2026-12-20 用户：
     * 「只露出一段 git 输出，应该显示的是上下文 yaml」）。
     */
    collapseUnchanged?: boolean;
}): React.JSX.Element {
    const host = React.useRef<HTMLDivElement | null>(null);
    const mergeRef = React.useRef<MergeView | null>(null);
    /** 右栏视图（只看右侧时 = 唯一那栏）：点击概览色块时滚它 */
    const viewRef = React.useRef<EditorView | null>(null);
    const same = before === after;
    const marks = React.useMemo(() => (same ? EMPTY_MARKS : changeMarksOf(before, after)), [before, after, same]);

    React.useEffect(() => {
        if (same) return;
        const parent = host.current;
        if (parent === null) return;
        if (rightOnly) {
            // 只看右侧 = 单编辑器 + unifiedMergeView（只排新文本，插入/修改高亮、删除段照旧标出）。
            // 不能靠隐藏 MergeView 的左栏：两栏的滚动同步还开着，隐藏侧 scrollTop 恒为 0，
            // 滚右栏会被同步回顶部（「无法滚动、自动回滚」）。
            const view = new EditorView({
                state: EditorState.create({
                    doc: after,
                    extensions: [
                        ...baseExtensions(yamlMode),
                        unifiedMergeView({
                            original: before,
                            highlightChanges: true,
                            gutter: true,
                            mergeControls: false,
                            ...(collapseUnchanged ? { collapseUnchanged: { margin: 3, minSize: 4 } } : {}),
                            diffConfig: { timeout: 300, scanLimit: 500 },
                        }),
                    ],
                }),
                parent,
            });
            viewRef.current = view;
            const stopDark = followDarkClass(view);
            return () => {
                stopDark();
                viewRef.current = null;
                view.destroy();
            };
        }
        const merge = new MergeView({
            a: { doc: before, extensions: baseExtensions(yamlMode) },
            b: { doc: after, extensions: baseExtensions(yamlMode) },
            parent,
            highlightChanges: true,
            gutter: true,
            ...(collapseUnchanged ? { collapseUnchanged: { margin: 3, minSize: 4 } } : {}),
            diffConfig: { timeout: 300, scanLimit: 500 },
        });
        merge.dom.style.height = '100%';
        merge.dom.style.width = '100%';
        mergeRef.current = merge;
        viewRef.current = merge.b;
        const stopDarkA = followDarkClass(merge.a);
        const stopDarkB = followDarkClass(merge.b);
        return () => {
            stopDarkA();
            stopDarkB();
            mergeRef.current = null;
            viewRef.current = null;
            merge.destroy();
        };
    }, [before, after, yamlMode, same, rightOnly, collapseUnchanged]);

    React.useEffect(() => {
        const view = viewRef.current;
        if (view !== null) applyFoldLevel(view, foldLevel);
        const merge = mergeRef.current;
        if (merge === null) return;
        applyFoldLevel(merge.a, foldLevel);
        applyFoldLevel(merge.b, foldLevel);
    }, [foldLevel, before, after, yamlMode, same, rightOnly]);

    const jumpToLine = React.useCallback((lineNo: number) => {
        const view = viewRef.current;
        if (view === null) return;
        const line = view.state.doc.line(Math.max(1, Math.min(lineNo, view.state.doc.lines)));
        view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) });
    }, []);

    if (same) {
        return <div className="py-1 text-xs text-muted-foreground">两侧文本逐行相同（没有实质变化）。</div>;
    }
    return (
        <div
            data-cm-pane={rightOnly ? 'right-only' : 'diff'}
            className={`relative flex min-h-0 flex-col overflow-hidden rounded-md border border-border/60 bg-background ${height}`}
        >
            <div ref={host} className="h-full w-full min-h-0 flex-1" />
            <ChangeOverview marks={marks} onJump={jumpToLine} />
        </div>
    );
}

