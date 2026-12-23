// A2uiBlock —— 把一段 A2UI 消息（v1.0 JSON）在聊天气泡里画成真实 UI。
//
// 为什么用 A2UI：agent 只发「组件类型 + 属性 + 数据绑定」的 JSON，渲染器按自己的
// Catalog 画组件 —— 模型不写 HTML/JS，能力边界由 catalog 定（见任务 #78 的调研）。
// 这条 PoC 复用的是官方 @a2ui/react 渲染器 + Basic Catalog（Text / Row / Column /
// Card / Button / TextField …），不自己造轮子。
//
// 协议是当前版 **A2UI 1.0**（v0.8 已废弃；1.0 的渲染器与 MessageProcessor 从包根入口导入，
// 只有 basic catalog 走 `/catalogs/basic/v1`）。组件字段速查 / 避坑见仓库知识库
// `.diy/knowledge/chat/a2ui.md`（bot 用 `read .diy/knowledge/chat/a2ui.md` 取）。
//
// 消息怎么进聊天：bot 在回复正文里写一个 `a2ui` 围栏代码块，内容是 A2UI 1.0
// 消息数组（createSurface → updateComponents → updateDataModel）。Markdown 的
// 代码块渲染处识别语言 `a2ui`，解析成功就交给本组件；解析失败 / 不完整（流式途中）
// 仍按普通代码块显示 —— 流式输出时不会闪一个空框。

import * as React from 'react';
import { A2uiSurface, MarkdownContext, type ReactCatalogComponent } from '@a2ui/react';
import { DirectJsonParser } from '@a2ui/agent';
import { renderMarkdown } from '@a2ui/markdown-it';
import { MessageProcessor, type SurfaceModel } from '@a2ui/web_core';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import type { AgentToRendererMessage } from '@a2ui/web_core/v1_0';

import type { FenceAction } from './types';

import { RichA2uiView } from './A2uiRichView';

/** Basic Catalog（v1.0）的 18 个组件名：出现别的（Chart / Heading / DataTable …）就走富组件渲染器。 */
const BASIC_COMPONENTS = new Set([
    'Text',
    'Image',
    'Icon',
    'Video',
    'AudioPlayer',
    'Row',
    'Column',
    'List',
    'Card',
    'Tabs',
    'Modal',
    'Divider',
    'Button',
    'TextField',
    'CheckBox',
    'ChoicePicker',
    'Slider',
    'DateTimeInput',
]);

/**
 * 消息里有没有「Basic Catalog 之外」的东西（富组件 / 图表 / 别的 catalogId）？
 * 有的话默认表面也回退到 RichA2uiView —— 这样 bot 在普通聊天里写 `Chart` 就能出图，
 * 不需要任何开关。
 */
function needsRichView(messages: AgentToRendererMessage[]): boolean {
    for (const message of messages as unknown as Array<Record<string, any>>) {
        const create = message['createSurface'];
        if (create?.catalogId !== undefined && create.catalogId !== basicCatalog.id) return true;
        for (const list of [create?.components, message['updateComponents']?.components]) {
            if (
                Array.isArray(list) &&
                list.some((c: any) => typeof c?.component === 'string' && !BASIC_COMPONENTS.has(c.component))
            ) {
                return true;
            }
        }
    }
    return false;
}

/** v1.0 信封的合法顶层键（与 web_core 的 AgentToRendererMessageSchema 对齐） */
const ENVELOPE_KEYS = [
    'createSurface',
    'updateComponents',
    'updateDataModel',
    'deleteSurface',
    'callRendererFunction',
    'agentFunctionResponse',
] as const;

/**
 * 官方 Direct JSON 解析器（`@a2ui/agent` 的 `DirectJsonParser`，专为模型输出设计）：
 * 容得下模型常见的「不严格」写法（字符串里裸换行 / 尾逗号），不像 `JSON.parse` 一下就挂。
 * 无状态，可复用一个实例。
 */
let jsonParser: DirectJsonParser | undefined;
function directJsonParser(): DirectJsonParser {
    jsonParser ??= new DirectJsonParser([basicCatalog]);
    return jsonParser;
}

/**
 * 解析一个 a2ui 围栏的正文为 A2UI 1.0 消息数组。
 *
 * 接受两种形状：消息数组 `[{version, createSurface}, …]`，或单条消息对象。
 * 解析走官方 `DirectJsonParser.compile`（容错：裸换行 / 尾逗号），不用手写 JSON.parse + 修补；
 * compile 不校验版本 / 信封（v0.9 / 随便的 `{foo:1}` 也会放过），版本与信封还是这里筛。
 * 不是 JSON / 不是 v1.0 信封 → 返回 undefined（调用方退回普通代码块）。
 */
export function parseA2uiMessages(source: string): AgentToRendererMessage[] | undefined {
    let list: unknown;
    try {
        list = directJsonParser().compile(source, true);
    } catch {
        return undefined;
    }
    if (!Array.isArray(list) || list.length === 0) return undefined;
    for (const item of list) {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) return undefined;
        const record = item as Record<string, unknown>;
        if (record['version'] !== '1.0') return undefined;
        if (!ENVELOPE_KEYS.some((key) => key in record)) return undefined;
    }
    return list as AgentToRendererMessage[];
}

export function A2uiBlock({
    messages,
    onAction,
    fallback,
}: {
    messages: AgentToRendererMessage[];
    /** 组件上的 action（按钮等）→ 交回宿主（聊天里发回一条消息） */
    onAction?: (action: FenceAction) => void;
    /** 校验/渲染失败时一起显示的内容（通常是原代码块，别把 JSON 吞掉） */
    fallback?: React.ReactNode;
}) {
    const rich = needsRichView(messages);
    const [surfaces, setSurfaces] = React.useState<SurfaceModel<ReactCatalogComponent>[]>([]);
    const [error, setError] = React.useState<string | undefined>(undefined);
    const onActionRef = React.useRef(onAction);
    // 渲染期不写 ref（React Compiler 判为 ref 渲染期访问）；effect 里同步最新回调
    React.useEffect(() => {
        onActionRef.current = onAction;
    }, [onAction]);

    React.useEffect(() => {
        // 含 Basic Catalog 之外组件 / 图表的消息用自己的渲染器（不走官方 Basic Catalog 的 MessageProcessor）。
        if (rich) return;
        const processor = new MessageProcessor<ReactCatalogComponent>([basicCatalog], (action) => {
            onActionRef.current?.(action);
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
    }, [messages, rich]);

    if (rich) {
        return (
            <RichA2uiView
                messages={messages as unknown as Record<string, unknown>[]}
                {...(onAction === undefined ? {} : { onAction })}
                {...(fallback === undefined ? {} : { fallback })}
            />
        );
    }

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
            <div
                className="a2ui-surface a2ui-scope my-2 rounded-lg border border-border bg-card p-2.5"
                data-slot="a2ui-block"
            >
                {surfaces.map((surface) => (
                    <A2uiSurface key={surface.id} surface={surface} />
                ))}
            </div>
        </MarkdownContext.Provider>
    );
}
