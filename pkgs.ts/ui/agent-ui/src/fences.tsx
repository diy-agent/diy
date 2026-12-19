// fences.tsx —— 围栏代码块渲染器的注册端口（与 entity-chat/extensions/fences 同接口的通用版）。
//
// Markdown 文本里 ```lang 的围栏块按语言查这张进程级注册表：有注册渲染器就交给它
// （A2UI / Mermaid 等在宿主装配时注册，如 apps/diy2 的 a2ui-extensions），没注册就走默认
// `<pre><code>`。agent-ui 本身不认识任何具体渲染实现（不 import @diy-agent/a2ui）。

import type { ReactNode } from 'react';

/** UI 组件上的操作事件（按钮等）→ 宿主发回一条消息 */
export interface FenceAction {
    name: string;
    context: Record<string, unknown>;
}

/** 一个围栏代码块的渲染器入参 */
export interface FenceRendererProps {
    code: string;
    language: string;
    /** 默认渲染（普通代码块）—— 渲染器不认 / 解析失败时原样退回 */
    fallback: ReactNode;
    onAction?: (action: FenceAction) => void;
}

export type FenceRenderer = (props: FenceRendererProps) => ReactNode;

const renderers = new Map<string, FenceRenderer>();

/** 注册一个（或几个语言共用的）围栏渲染器；语言名大小写不敏感。 */
export function registerFenceRenderer(languages: string | readonly string[], renderer: FenceRenderer): void {
    const list = typeof languages === 'string' ? [languages] : languages;
    for (const language of list) renderers.set(language.toLowerCase(), renderer);
}

/** 查某个语言的围栏渲染器；没有注册返回 undefined（走默认代码块）。 */
export function getFenceRenderer(language: string): FenceRenderer | undefined {
    return renderers.get(language.toLowerCase());
}

/** 测试用：清空注册表（生产路径不调）。 */
export function clearFenceRenderers(): void {
    renderers.clear();
}

export type TextFenceBlock = { kind: 'text'; text: string } | { kind: 'code'; language: string; code: string };

/**
 * 修补「粘在一起的围栏」：模型输出偶尔少换行，把下一段的开启围栏粘在上一行正文末尾
 * （实测：`批 1 等你验收。```mermaid`），GFM 就不把它当围栏（必须在行首）——
 * 整张图变成一行纯文本、后面的块跟着乱。这里在解析前把围栏行请回行首：
 *   · 开启围栏粘在前文末尾（带语言名，如 `……```mermaid`）→ 拆成前文行 + 围栏行；
 *   · 围栏内的关闭 ``` 粘在代码末尾 / 后面直接跟正文 → 拆到独立行。
 * 围栏内部代码不动（只认第一个 ``` 作为关闭）。
 */
export function normalizeFences(text: string): string {
    if (!text.includes('```')) return text;
    const lines = text.split('\n');
    const out: string[] = [];
    let inFence = false;
    for (const line of lines) {
        if (!inFence) {
            // 开启围栏粘在前文末尾：要求带语言名（`……```mermaid`），避免误伤行尾的裸 ``` 行内写法
            const glued = /^(.*?)(```[A-Za-z0-9_+-]+)\s*$/.exec(line);
            if (glued !== null && glued[1].trim() !== '') {
                out.push(glued[1].trimEnd());
                out.push(glued[2]);
                inFence = true;
                continue;
            }
            if (/^\s*```([^\s`]*)\s*$/.test(line)) inFence = true;
            out.push(line);
            continue;
        }
        if (/^\s*```\s*$/.test(line)) {
            inFence = false;
            out.push('```');
            continue;
        }
        // 关闭围栏粘在代码末尾（`... const x = 1``` `，要求 ``` 在行尾）
        const trailing = /^(.*?)```\s*$/.exec(line);
        if (trailing !== null && trailing[1].trim() !== '') {
            out.push(trailing[1]);
            out.push('```');
            inFence = false;
            continue;
        }
        // 关闭围栏写在行首、后面直接跟正文（```后有话）
        const leading = /^\s*```(.*)$/.exec(line);
        if (leading !== null && leading[1].trim() !== '') {
            out.push('```');
            inFence = false;
            out.push(leading[1].trim());
            continue;
        }
        // 代码行中间出现的 ``` 不关围栏（如文档里举例「用 ``` 包起来」）
        out.push(line);
    }
    return out.join('\n');
}

/**
 * 把一段文本按 ``` 围栏拆成 text / code 块（纯函数）。
 * 先过 normalizeFences 把「粘住的围栏」拆回行首；未闭合的围栏按普通文本原样保留
 * （流式输出途中不会闪一个残缺代码块）。
 */
export function splitFences(text: string): TextFenceBlock[] {
    const lines = normalizeFences(text).split('\n');
    const blocks: TextFenceBlock[] = [];
    const buffer: string[] = [];
    let fence: { language: string; lines: string[] } | undefined;
    const flushText = (): void => {
        if (buffer.length === 0) return;
        blocks.push({ kind: 'text', text: buffer.join('\n') });
        buffer.length = 0;
    };
    for (const line of lines) {
        if (fence === undefined) {
            const open = /^```([^\s`]*)\s*$/.exec(line);
            if (open !== null) {
                flushText();
                fence = { language: (open[1] ?? '').toLowerCase(), lines: [] };
            } else {
                buffer.push(line);
            }
        } else if (/^```\s*$/.test(line)) {
            blocks.push({ kind: 'code', language: fence.language, code: fence.lines.join('\n') });
            fence = undefined;
        } else {
            fence.lines.push(line);
        }
    }
    if (fence !== undefined) {
        // 未闭合：把开头那行 + 已收集内容按原文回退成 text（并回并前面紧邻的 text 块）
        const raw = [`\`\`\`${fence.language}`, ...fence.lines].join('\n');
        const last = blocks[blocks.length - 1];
        if (last !== undefined && last.kind === 'text') {
            blocks[blocks.length - 1] = { kind: 'text', text: `${last.text}\n${raw}` };
        } else {
            blocks.push({ kind: 'text', text: raw });
        }
    } else {
        flushText();
    }
    return blocks;
}
