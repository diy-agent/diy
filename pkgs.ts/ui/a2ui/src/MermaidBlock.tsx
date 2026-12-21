// MermaidBlock —— ` ```mermaid ` 围栏：mermaid 文本 → SVG 图形（流程图 / 结构图 / 时序图 / 脑图）。
//
// 为什么放 Markdown 层而不是 A2UI 组件（2026-12-15 用户问）：
//   · 图形是「怎么把一段内容画出来」，不是交互控件；mermaid 是纯文本、模型最熟的图语法，
//     放进 A2UI 还要自己定一套节点/边 schema 让模型学 —— 收益低。
//   · A2UI 负责交互 UI（卡片 / 表单 / 按钮 / 数据表格）；两者可以同一条回复里并用。
//
// 实现：lazy `import('mermaid')`（不进首屏包；SSR 时只出占位），`securityLevel: 'strict'`
// 生成 SVG；明暗跟 `<html class="dark">`（diy2 主题）走，不再各自用系统偏好。
//
// 顶部 bar（2026-12-19 用户提）：像代码块一样有一条 header —— 左边 `mermaid` 标签，
// 右边「源码 / 图形」切换键（图形渲染失败或想抄代码时能直接看原文）。
// 图形区双击进 MediaZoom 贴顶全宽 drawer 放大查看（可拖高度 + 缩放/平移）。

import * as React from 'react';
import { CodeIcon, EyeIcon } from 'lucide-react';

import { Button, MediaZoom } from '@diy-agent/ui-shadcn';

import { normalizeMermaid } from './mermaidNormalize';
import { isStaleChunkError, reloadForStaleChunk } from './staleChunk';

/**
 * 惰性加载 mermaid（动态 import 放在组件外）：React Compiler 不编译模块级函数，
 * 写在组件里会报「(BuildHIR::lowerExpression) Handle Import expressions」并跳过组件优化。
 */
async function loadMermaid() {
    const mod = await import('mermaid');
    return mod.default;
}

/** 渲染 mermaid 源码；原样解析失败时用 normalizeMermaid 的修补再试一次（React Compiler 不编译模块级函数）。 */
async function renderMermaid(code: string, runId: string, dark: boolean): Promise<string> {
    const mermaid = await loadMermaid();
    mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: dark ? 'dark' : 'neutral',
        fontFamily: 'inherit',
        // 渲染失败时不要把错误图插进 document.body（会在页面底部堆一堆
        // 「Syntax error in text / mermaid version …」把布局撑坏）；失败由我们自己展示
        suppressErrorRendering: true,
    });
    try {
        const rendered = await mermaid.render(runId, code);
        return rendered.svg;
    } catch (first) {
        const fixed = normalizeMermaid(code);
        if (fixed === code) throw first;
        const rendered = await mermaid.render(`${runId}-fixed`, fixed);
        return rendered.svg;
    }
}

export function MermaidBlock({
    code,
    fallback,
}: {
    code: string;
    /** 渲染失败时一起显示的内容（原代码块） */
    fallback?: React.ReactNode;
}) {
    const rawId = React.useId();
    const id = `mermaid-${rawId.replace(/[^A-Za-z0-9_]/g, '')}`;
    const [svg, setSvg] = React.useState<string | undefined>(undefined);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const [reloading, setReloading] = React.useState(false);
    const [view, setView] = React.useState<'graph' | 'source'>('graph');
    const [dark, setDark] = React.useState<boolean>(() =>
        typeof document === 'undefined' ? false : document.documentElement.classList.contains('dark'),
    );

    // diy2 的明暗是 ThemePicker 挂在 <html class="dark"> 上的（不是 prefers-color-scheme）
    React.useEffect(() => {
        if (typeof document === 'undefined') return;
        const root = document.documentElement;
        const observer = new MutationObserver(() => setDark(root.classList.contains('dark')));
        observer.observe(root, { attributes: true, attributeFilter: ['class'] });
        return () => observer.disconnect();
    }, []);

    // 每次渲染用新的临时 id：流式输出 / 切明暗时前一次 mermaid.render 可能还没完，
    // 同名 id 并发会撞 mermaid 的临时容器（报 element not found / 重复 id）。
    const runRef = React.useRef(0);
    React.useEffect(() => {
        let cancelled = false;
        const runId = `${id}-${++runRef.current}`;
        setSvg(undefined);
        setError(undefined);
        setReloading(false);
        void (async () => {
            try {
                const svgText = await renderMermaid(code, runId, dark);
                if (!cancelled) setSvg(svgText);
            } catch (cause) {
                if (cancelled) return;
                // 发版 / 重建后旧页面的 chunk 没了：自动刷新一次（冷却中 / storage 不可用则照常报错）
                if (isStaleChunkError(cause) && reloadForStaleChunk()) {
                    setReloading(true);
                    return;
                }
                setError(cause instanceof Error ? cause.message : String(cause));
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [code, dark, id]);

    const bar = (
        <div
            data-slot="mermaid-bar"
            className="flex items-center justify-between gap-2 border-b border-border bg-muted/40 px-2.5 py-1"
        >
            <span className="font-mono text-xs lowercase text-muted-foreground">mermaid</span>
            <Button
                data-slot="mermaid-view-toggle"
                variant="ghost"
                size="xs"
                title={view === 'graph' ? '查看源码' : '查看图形'}
                aria-label={view === 'graph' ? '查看源码' : '查看图形'}
                onClick={() => setView((prev) => (prev === 'graph' ? 'source' : 'graph'))}
            >
                {view === 'graph' ? <CodeIcon /> : <EyeIcon />}
                {view === 'graph' ? '源码' : '图形'}
            </Button>
        </div>
    );

    const source = (
        <pre data-slot="mermaid-source" className="overflow-x-auto p-3 font-mono text-xs leading-relaxed">
            <code>{code}</code>
        </pre>
    );

    let body: React.ReactNode;
    if (view === 'source') {
        body = source;
    } else if (error !== undefined) {
        body = (
            <div className="space-y-2 p-3">
                <div className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-md border border-destructive/50 bg-destructive/5 px-2 py-1.5 text-xs text-destructive">
                    Mermaid 渲染失败：{error}
                </div>
                {isStaleChunkError(error) && (
                    <div className="flex items-center gap-2 text-xs text-muted-foreground">
                        <span>页面可能已更新（旧资源失效），刷新页面即可恢复。</span>
                        <Button variant="outline" size="xs" onClick={() => window.location.reload()}>
                            刷新页面
                        </Button>
                    </div>
                )}
                {fallback}
            </div>
        );
    } else if (svg === undefined) {
        body = (
            <div className="p-3 text-xs text-muted-foreground">
                {reloading ? '页面已更新，正在刷新…' : '渲染图形中…'}
            </div>
        );
    } else {
        const graph = (
            <div data-slot="mermaid-graph" className="overflow-x-auto p-3" title="双击放大查看">
                <div
                    className="flex justify-center [&_svg]:h-auto [&_svg]:max-w-full"
                    dangerouslySetInnerHTML={{ __html: svg }}
                />
            </div>
        );
        // 双击打开放大浮层（贴顶全宽 drawer + 可拖高度 + 缩放）：同一份 SVG 放进浮层里再画一次
        const zoomContent = (
            <div
                className="flex h-full w-full items-center justify-center [&_svg]:h-auto [&_svg]:max-h-full [&_svg]:max-w-full"
                dangerouslySetInnerHTML={{ __html: svg }}
            />
        );
        body = (
            <MediaZoom as="div" title="Mermaid 图" className="block w-full" content={zoomContent}>
                {graph}
            </MediaZoom>
        );
    }

    return (
        <div className="my-2 overflow-hidden rounded-lg border border-border bg-card" data-slot="mermaid-block">
            {bar}
            {body}
        </div>
    );
}
