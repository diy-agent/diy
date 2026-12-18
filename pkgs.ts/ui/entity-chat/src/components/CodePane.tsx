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
import { defaultHighlightStyle, foldEffect, foldGutter, foldService, foldedRanges, syntaxHighlighting, unfoldEffect } from '@codemirror/language';
import { MergeView } from '@codemirror/merge';
import { EditorState, type Extension, type StateEffect } from '@codemirror/state';
import { EditorView, lineNumbers } from '@codemirror/view';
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
});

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
    '.cm-collapsedLines': {
        cursor: 'pointer',
        color: 'var(--muted-foreground)',
        backgroundColor: 'var(--muted)',
        padding: '0 4px',
    },
});

function baseExtensions(yamlMode: boolean): Extension[] {
    return [
        lineNumbers(),
        foldGutter(),
        indentFoldService,
        EditorState.readOnly.of(true),
        EditorView.editable.of(false),
        ...(yamlMode ? [yaml()] : []),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        cmPhrases,
        cmTheme,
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
    valueRef.current = value;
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
        return () => {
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
}: {
    before: string;
    after: string;
    height?: string;
    /** 展开到第几层（0 = 只露顶层）；只折起更深层，仍可逐行点折叠标展开；缺省 = 不做层次折叠 */
    foldLevel?: number | undefined;
    yaml?: boolean;
    /** 只看右侧新内容（全宽，保留 diff 高亮），不显示左栏 */
    rightOnly?: boolean;
}): React.JSX.Element {
    const host = React.useRef<HTMLDivElement | null>(null);
    const mergeRef = React.useRef<MergeView | null>(null);
    const same = before === after;

    React.useEffect(() => {
        if (same) return;
        const parent = host.current;
        if (parent === null) return;
        const merge = new MergeView({
            a: { doc: before, extensions: baseExtensions(yamlMode) },
            b: { doc: after, extensions: baseExtensions(yamlMode) },
            parent,
            highlightChanges: true,
            gutter: true,
            collapseUnchanged: { margin: 3, minSize: 4 },
            diffConfig: { timeout: 300, scanLimit: 500 },
        });
        merge.dom.style.height = '100%';
        merge.dom.style.width = '100%';
        mergeRef.current = merge;
        return () => {
            mergeRef.current = null;
            merge.destroy();
        };
    }, [before, after, yamlMode, same]);

    // 「只看右侧」：把 MergeView 的左栏隐藏、右栏 flex 自然铺满全宽 ——
    // 不重建编辑器，diff 高亮 / 未变行折叠 / 滚动同步全部保留。
    React.useEffect(() => {
        const merge = mergeRef.current;
        if (merge === null) return;
        const wrapA = merge.a.dom.parentElement;
        if (wrapA !== null) wrapA.style.display = rightOnly ? 'none' : '';
    }, [rightOnly, before, after, yamlMode, same]);

    React.useEffect(() => {
        const merge = mergeRef.current;
        if (merge === null) return;
        applyFoldLevel(merge.a, foldLevel);
        applyFoldLevel(merge.b, foldLevel);
    }, [foldLevel, before, after, yamlMode, same]);

    if (same) {
        return <div className="py-1 text-xs text-muted-foreground">两侧文本逐行相同（没有实质变化）。</div>;
    }
    return (
        <div
            data-cm-pane={rightOnly ? 'right-only' : 'diff'}
            className={`flex min-h-0 flex-col overflow-hidden rounded-md border border-border/60 bg-background ${height}`}
        >
            <div ref={host} className={`h-full w-full min-h-0 flex-1 ${height}`} />
        </div>
    );
}

