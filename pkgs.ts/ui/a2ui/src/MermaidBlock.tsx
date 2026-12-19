// MermaidBlock —— ` ```mermaid ` 围栏：mermaid 文本 → SVG 图形（流程图 / 结构图 / 时序图 / 脑图）。
//
// 为什么放 Markdown 层而不是 A2UI 组件（2026-12-15 用户问）：
//   · 图形是「怎么把一段内容画出来」，不是交互控件；mermaid 是纯文本、模型最熟的图语法，
//     放进 A2UI 还要自己定一套节点/边 schema 让模型学 —— 收益低。
//   · A2UI 负责交互 UI（卡片 / 表单 / 按钮 / 数据表格）；两者可以同一条回复里并用。
//
// 实现：lazy `import('mermaid')`（不进首屏包；SSR 时只出占位），`securityLevel: 'strict'`
// 生成 SVG；明暗跟 `<html class="dark">`（diy2 主题）走，不再各自用系统偏好。

import * as React from 'react';

import { MediaZoom } from '@diy-agent/ui-shadcn';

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
        void (async () => {
            try {
                const mermaid = (await import('mermaid')).default;
                mermaid.initialize({
                    startOnLoad: false,
                    securityLevel: 'strict',
                    theme: dark ? 'dark' : 'neutral',
                    fontFamily: 'inherit',
                });
                const rendered = await mermaid.render(runId, code);
                if (!cancelled) setSvg(rendered.svg);
            } catch (cause) {
                if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [code, dark, id]);

    if (error !== undefined) {
        return (
            <>
                <div className="my-2 rounded-md border border-destructive/50 bg-destructive/5 px-2 py-1.5 text-xs text-destructive">
                    Mermaid 渲染失败：{error}
                </div>
                {fallback}
            </>
        );
    }

    if (svg === undefined) {
        return (
            <div
                className="my-2 rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground"
                data-slot="mermaid-block"
            >
                渲染图形中…
            </div>
        );
    }

    // 双击打开放大浮层（半屏 + 可拖高度 + 缩放）：同一份 SVG 放进浮层里再画一次
    const zoomContent = (
        <div
            className="flex h-full w-full items-center justify-center [&_svg]:h-auto [&_svg]:max-h-full [&_svg]:max-w-full"
            dangerouslySetInnerHTML={{ __html: svg }}
        />
    );
    return (
        <MediaZoom as="div" title="Mermaid 图" content={zoomContent}>
            <div
                className="my-2 overflow-x-auto rounded-lg border border-border bg-card p-3"
                data-slot="mermaid-block"
                title="双击放大查看"
            >
                <div
                    className="flex justify-center [&_svg]:h-auto [&_svg]:max-w-full"
                    dangerouslySetInnerHTML={{ __html: svg }}
                />
            </div>
        </MediaZoom>
    );
}
