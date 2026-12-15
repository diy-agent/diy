// A2uiBlock —— 把一段 A2UI 消息（v0.9 JSON）在聊天气泡里画成真实 UI。
//
// 为什么用 A2UI：agent 只发「组件类型 + 属性 + 数据绑定」的 JSON，渲染器按自己的
// Catalog 画组件 —— 模型不写 HTML/JS，能力边界由 catalog 定（见任务 #78 的调研）。
// 这条 PoC 复用的是官方 @a2ui/react 渲染器 + Basic Catalog（Text / Row / Column /
// Card / Button / TextField …），不自己造轮子。
//
// 消息怎么进聊天：bot 在回复正文里写一个 `a2ui` 围栏代码块，内容是 A2UI v0.9
// 消息数组（createSurface → updateComponents → updateDataModel）。Markdown 的
// 代码块渲染处识别语言 `a2ui`，解析成功就交给本组件；解析失败 / 不完整（流式途中）
// 仍按普通代码块显示 —— 流式输出时不会闪一个空框。

import * as React from 'react';
import { A2uiSurface, MarkdownContext, type ReactCatalogComponent } from '@a2ui/react/v0_9';
import { renderMarkdown } from '@a2ui/markdown-it';
import { MessageProcessor, type A2uiClientAction, type A2uiMessage, type SurfaceModel } from '@a2ui/web_core/v0_9';
import { basicCatalog } from '@a2ui/web_core/v0_9/basic_catalog';

/** v0.9 信封的四种合法顶层键（与 web_core 的 A2uiMessageSchema 对齐） */
const ENVELOPE_KEYS = ['createSurface', 'updateComponents', 'updateDataModel', 'deleteSurface'] as const;

/**
 * 解析一个 a2ui 围栏的正文为 A2UI 消息数组。
 *
 * 接受两种形状：消息数组 `[{version, createSurface}, …]`，或单条消息对象。
 * 不是合法 JSON / 不是 v0.9 信封 → 返回 undefined（调用方退回普通代码块）。
 */
export function parseA2uiMessages(source: string): A2uiMessage[] | undefined {
    let parsed: unknown;
    try {
        parsed = JSON.parse(source);
    } catch {
        return undefined;
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (list.length === 0) return undefined;
    for (const item of list) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined;
        const record = item as Record<string, unknown>;
        if (typeof record['version'] !== 'string' || !record['version'].startsWith('v0.9')) return undefined;
        if (!ENVELOPE_KEYS.some((key) => key in record)) return undefined;
    }
    return list as A2uiMessage[];
}

export function A2uiBlock({
    messages,
    onAction,
    fallback,
}: {
    messages: A2uiMessage[];
    /** 组件上的 action（按钮等）→ 交回宿主（聊天里发回一条消息） */
    onAction?: (action: A2uiClientAction) => void;
    /** 校验/渲染失败时一起显示的内容（通常是原代码块，别把 JSON 吞掉） */
    fallback?: React.ReactNode;
}) {
    const [surfaces, setSurfaces] = React.useState<SurfaceModel<ReactCatalogComponent>[]>([]);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const onActionRef = React.useRef(onAction);
    onActionRef.current = onAction;

    React.useEffect(() => {
        const processor = new MessageProcessor<ReactCatalogComponent>([basicCatalog], (action) => {
            onActionRef.current?.(action as A2uiClientAction);
        });
        const created = processor.onSurfaceCreated((surface) => {
            setSurfaces((prev) => [...prev.filter((s) => s.id !== surface.id), surface]);
        });
        const deleted = processor.onSurfaceDeleted((id) => {
            setSurfaces((prev) => prev.filter((s) => s.id !== id));
        });
        try {
            processor.processMessages(messages);
            setSurfaces(Array.from(processor.model.surfacesMap.values()));
            setError(undefined);
        } catch (cause) {
            setError(cause instanceof Error ? cause.message : String(cause));
        }
        return () => {
            created.unsubscribe();
            deleted.unsubscribe();
            processor.dispose();
        };
    }, [messages]);

    if (error !== undefined) {
        return (
            <>
                <div className="my-2 rounded-md border border-destructive/50 bg-destructive/5 px-2 py-1.5 text-xs text-destructive">
                    A2UI 渲染失败：{error}
                </div>
                {fallback}
            </>
        );
    }

    return (
        <MarkdownContext.Provider value={renderMarkdown}>
            <div className="a2ui-surface my-2 rounded-lg border border-border bg-card p-2.5" data-slot="a2ui-block">
                {surfaces.map((surface) => (
                    <A2uiSurface key={surface.id} surface={surface} />
                ))}
            </div>
        </MarkdownContext.Provider>
    );
}
