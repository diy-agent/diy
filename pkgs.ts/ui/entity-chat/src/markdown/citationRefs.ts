// citationRefs.ts —— 正文里的「引用记号」识别（remark 插件，2026-12-10）
//
// 用户 2026-12-10：「#787 这种表示法需要 inline-citation 能提示出来，某些特殊数据符号
// 需要能展示甚至导航过去」。
//
// 分工（与 components/CiteChip.tsx 一起看）：
//   · 本文件只做**识别**：text 节点 → 引用记号（`task:23` / `gh:787` / `path:docs/x.md`），
//     产物仍是标准 markdown link 节点 —— react-markdown 的 `components.a` 接管成 chip。
//   · 查数据 / 画卡片 / 跳去哪，都在 CiteChip 与宿主那边（本文件不认识 React）。
//
// 为什么在 mdast 层做而不是渲染后正则：代码块（`code`）、行内代码（`inlineCode`）、
// 裸 URL（remark-gfm 已转成 link 节点）天然不会被碰到 —— 在 HTML 上再扫一遍要自己
// 重新实现这三条边界，必然漏。
//
// 语法约定（用户 2026-12-10 拍板「任务号优先」）：
//   · 裸 `#23`            → 任务号（应用内实体，能导航）
//   · `PR #787` / `gh#787` → GitHub PR（`gh#` 是我们自己补的紧凑写法）
//   · `docs/plans/x.md` 这类仓库路径 → path:（悬停看路径，点开交给宿主）

/** 一个引用记号（`kind` 决定 chip 怎么画、往哪跳） */
export interface CitationToken {
    kind: 'task' | 'gh' | 'path';
    /** task: 号码（数字串）；gh: PR 号；path: 仓库相对路径 */
    value: string;
    /** 原始写法的整段文本（`PR #787` / `#23` / `docs/x.md`）—— chip 上的显示文本 */
    text: string;
}

/** 一段文本切出来的片段：普通文本 or 引用 */
export type CitationPart = { type: 'text'; value: string } | { type: 'cite'; token: CitationToken };

/**
 * 识别一条引用（从 `text[pos]` 起）。不命中返回 `undefined`。
 *
 * 优先级：PR > 路径 > 裸任务号。PR 必须先试 —— `PR #787` 里的 `#787` 不能被当成任务号。
 */
function matchAt(text: string, pos: number): { token: CitationToken; length: number } | undefined {
    const rest = text.slice(pos);

    // ① PR：`PR #787` / `Gh #787` / `gh#787`（前面不能紧贴字母，避免 `DSL#1` 这类误伤）
    const pr = /^(?:PR|Gh|GH|gh)\s?#(\d{1,6})(?!\d)/.exec(rest);
    if (pr !== null && !/[A-Za-z0-9]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'gh', value: pr[1]!, text: pr[0] }, length: pr[0].length };
    }

    // ② 仓库路径：`docs/…` / `pkgs.ts/…` / `apps/…` / `scripts/…`（必须有扩展名，减少误伤）
    const path =
        /^((?:docs|pkgs\.ts|apps|scripts|pkgs|hosts|packages)\/(?:[\w.@-]+\/)*[\w.@-]+\.[A-Za-z0-9]+)/.exec(rest);
    if (path !== null && !/[\w/]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'path', value: path[1]!, text: path[1]! }, length: path[1]!.length };
    }

    // ③ 裸任务号：`#23`。排除 `word#23`、`##`、`#/`（锚点 / 颜色 / 标题都别进来）
    const task = /^#(\d{1,6})(?!\d)/.exec(rest);
    if (task !== null && !/[\w#/]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'task', value: task[1]!, text: task[0] }, length: task[0].length };
    }

    return undefined;
}

/**
 * 把一段纯文本切成「文本 / 引用」片段。导出来是为了能单测（不依赖 mdast）。
 *
 * 没有引用时返回**一个** text 片段（调用方据此跳过、不改节点）。
 */
export function splitCitations(text: string): CitationPart[] {
    const parts: CitationPart[] = [];
    let cursor = 0;
    let plainStart = 0;

    while (cursor < text.length) {
        const hit = matchAt(text, cursor);
        if (hit === undefined) {
            cursor += 1;
            continue;
        }
        if (cursor > plainStart) parts.push({ type: 'text', value: text.slice(plainStart, cursor) });
        parts.push({ type: 'cite', token: hit.token });
        cursor += hit.length;
        plainStart = cursor;
    }

    if (plainStart < text.length) parts.push({ type: 'text', value: text.slice(plainStart) });
    return parts.length === 0 ? [{ type: 'text', value: text }] : parts;
}

/** mdast 的最小形状（不引 @types/mdast：这里只要 type / value / children） */
interface MdNode {
    type: string;
    value?: string;
    children?: MdNode[];
    url?: string;
}

/** link 里不再往下拆（否则 chip 里套 chip）；代码节点本就没有 text 子节点 */
const OPAQUE = new Set(['link', 'image', 'code', 'inlineCode', 'html', 'yaml', 'math']);

/** 把 `task:` / `gh:` / `path:` 拼成 link 节点（url 就是 scheme 本身，渲染层认得） */
function linkOf(token: CitationToken): MdNode {
    return {
        type: 'link',
        url: `${token.kind}:${token.value}`,
        children: [{ type: 'text', value: token.text }],
    };
}

function processChildren(node: MdNode): void {
    if (node.children === undefined) return;
    const next: MdNode[] = [];
    for (const child of node.children) {
        if (child.type === 'text' && typeof child.value === 'string') {
            const parts = splitCitations(child.value);
            if (parts.length === 1 && parts[0]!.type === 'text') {
                next.push(child);
                continue;
            }
            for (const part of parts) {
                next.push(part.type === 'text' ? { type: 'text', value: part.value } : linkOf(part.token));
            }
            continue;
        }
        if (!OPAQUE.has(child.type)) processChildren(child);
        next.push(child);
    }
    node.children = next;
}

/**
 * remark 插件：正文 text 节点 → 引用 link 节点。
 *
 * 挂法见 `components/Markdown.tsx` 的 `remarkPlugins`。
 */
export function remarkCitations() {
    return (tree: unknown): void => {
        processChildren(tree as MdNode);
    };
}
