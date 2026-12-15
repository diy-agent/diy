// a2uiExpress —— 把 A2UI Express 紧凑 DSL 编译成 A2UI 1.0 消息（官方 @a2ui/agent SDK）。
//
// Express 是 A2UI 的模型侧格式（`specification/inference_formats/express`）：
// 模型一行写一个组件（`root = Column([title])`），宿主侧用 `@a2ui/agent` 的
// 编译器按 catalog schema 校验并展开成标准 1.0 JSON —— 模型不用写括号/引号，
// token 比 JSON 少一半左右（官方口径 55%~70%）。
//
// 这里只做「给定一段 Express 文本 → 编译出一组 1.0 消息」，渲染仍交给 A2uiBlock。

import {
    A2uiGenerator,
    CatalogConfig,
    ExpressFormatFactory,
    InMemoryCatalogProvider,
    type A2uiRequestProcessor,
    type RendererCapabilities,
} from '@a2ui/agent';
import { basicCatalog } from '@a2ui/web_core/catalogs/basic/v1';
import type { AgentToRendererMessage } from '@a2ui/web_core/v1_0';

/** 渲染器能力声明：只支持 1.0 + Basic Catalog（与聊天里用的那份一致） */
const CAPS: Record<string, RendererCapabilities> = {
    '1.0': { supportedCatalogIds: [basicCatalog.id] },
};

let createProcessor: ((surfaceId: string) => A2uiRequestProcessor) | undefined;

/**
 * 惰性建 SDK（一次性、模块级缓存）：CatalogConfig 从 basicCatalog.toJson() 来，
 * 不必额外打包一份 catalog.json；@a2ui/agent 的解析器（ANTLR）较重，第一次编译才加载。
 */
function processorFor(surfaceId: string): A2uiRequestProcessor {
    if (createProcessor === undefined) {
        const doc = (basicCatalog as unknown as { toJson: () => Record<string, unknown> }).toJson();
        const config = new CatalogConfig(new InMemoryCatalogProvider(doc).load());
        const generator = new A2uiGenerator([config]);
        createProcessor = (id) => generator.createProcessor(CAPS, new ExpressFormatFactory({ surfaceId: id }));
    }
    return createProcessor(surfaceId);
}

export type ExpressCompileResult = { messages: AgentToRendererMessage[] } | { error: string };

/**
 * 编译一段 Express 正文（不含 `<a2ui>` 标签，围栏内容就是正文）。
 *
 * 失败（语法错 / catalog 校验不过）返回 `{ error }`，由组件显示错误 + 原代码块。
 */
export function compileA2uiExpress(source: string, surfaceId: string): ExpressCompileResult {
    try {
        const processor = processorFor(surfaceId);
        // SDK 的 wrapped 模式要求 <a2ui> 哨兵标签；围栏本身就是边界，这里套上。
        const parts = processor.parseResponse(`<a2ui>\n${source}\n</a2ui>`);
        const messages = parts.flatMap((part) => (part.type === 'a2ui' ? part.a2ui : []));
        if (messages.length === 0) {
            return { error: 'Express 没有编译出任何消息（需要一行 `root = …`）' };
        }
        return { messages };
    } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) };
    }
}
