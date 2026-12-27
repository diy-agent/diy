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
// 语法约定（2026-12-12 初裁；2026-12-20 用户统一：`#` 留给 GitHub，我们的带字母前缀）：
//   · 裸 `#962`            → GitHub PR / issue（`#` 留给 GitHub，不再当任务号）
//   · `#B2`                → 批 2（兑换 `#批2`）
//   · `#W3`                → WorkItem 3（兑换 `#WorkItem3`；旧写法 `#R3` / `u3` 仍作兼容别名）
//   · `t23`                → 任务号（应用内实体，能定位到侧栏那一行）
//   · `PR #787` / `gh#787` → GitHub PR（显式写法，仍然认）
//   · `docs/testing.md` 这类仓库路径 → path:（悬停看路径，点开交给宿主）
//   · `@1`                 → 任务提及（输入框选任务形成的 chip；与正文引用并存）

/** 一个引用记号（`kind` 决定 chip 怎么画、往哪跳） */
export interface CitationToken {
    kind: 'goal' | 'batch' | 'task' | 'mention' | 'gh' | 'path';
    /** goal/batch/task/mention: 号码（数字串）；gh: PR 号；path: 仓库相对路径 */
    value: string;
    /** 原始写法的整段文本（`PR #787` / `#23` / `docs/x.md`）—— chip 上的显示文本 */
    text: string;
}

/** 一段文本切出来的片段：普通文本 or 引用 */
export type CitationPart = { type: 'text'; value: string } | { type: 'cite'; token: CitationToken };

/**
 * 识别一条引用（从 `text[pos]` 起）。不命中返回 `undefined`。
 *
 * 优先级：PR > 路径 > WorkItem（`#W3` / 旧 `#R3`、`u41`）> 批（`#B2`）> 任务（`t23`）>
 * 任务提及（`@1`）> 裸 `#962`（GitHub PR / issue）。
 * PR 必须先试 —— `PR #787` 里的 `#787` 不能被当成裸号；带字母的前缀各自独立，
 * 不会互相吃掉（`#W3` 里的 `3` 不再单独匹配为裸 `#`）。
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

    // ③ WorkItem 号：`#W3`（2026-12-27 现行）；旧写法 `#R3` / `u41` 仍认（兼容存量文本）
    const reqRef = /^#W(\d{1,6})(?![\w])/.exec(rest);
    if (reqRef !== null && !/[A-Za-z0-9_#/]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'goal', value: reqRef[1]!, text: reqRef[0] }, length: reqRef[0].length };
    }
    const reqLegacyRef = /^#R(\d{1,6})(?![\w])/.exec(rest);
    if (reqLegacyRef !== null && !/[A-Za-z0-9_#/]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'goal', value: reqLegacyRef[1]!, text: reqLegacyRef[0] }, length: reqLegacyRef[0].length };
    }
    const goal = /^u(\d{1,6})(?![\w])/.exec(rest);
    if (goal !== null && !/[A-Za-z0-9_]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'goal', value: goal[1]!, text: goal[0] }, length: goal[0].length };
    }

    // ③b 批号：`#B2`（兑换 `#批2`）
    const batch = /^#B(\d{1,6})(?![\w])/.exec(rest);
    if (batch !== null && !/[A-Za-z0-9_#/]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'batch', value: batch[1]!, text: batch[0] }, length: batch[0].length };
    }

    // ④ 任务号：`t23`（应用内实体，能定位到侧栏那一行）
    const task = /^t(\d{1,6})(?![\w])/.exec(rest);
    if (task !== null && !/[A-Za-z0-9_]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'task', value: task[1]!, text: task[0] }, length: task[0].length };
    }

    // ④b 任务提及 `@1`（2026-12-20 u34）：与输入框里的任务 chip 同一写法
    const mention = /^@(\d{1,6})(?![0-9A-Za-z_])/.exec(rest);
    if (mention !== null && !/[A-Za-z0-9_.@]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'mention', value: mention[1]!, text: mention[0] }, length: mention[0].length };
    }

    // ⑤ 裸 `#962` → GitHub PR / issue（2026-12-12 用户裁：`#` 留给 GitHub 惯例）
    //    排除 `word#962`、`##`、`#/`（锚点 / 颜色 / 标题都别进来）
    const gh = /^#(\d{1,6})(?!\d)/.exec(rest);
    if (gh !== null && !/[\w#/]/.test(text[pos - 1] ?? '')) {
        return { token: { kind: 'gh', value: gh[1]!, text: gh[0] }, length: gh[0].length };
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

/** 把 `task:` / `mention:` / `gh:` / `path:` 拼成 link 节点（url 就是 scheme 本身，渲染层认得） */
function linkOf(token: CitationToken): MdNode {
    return {
        type: 'link',
        url: `${token.kind === 'mention' ? 'mention' : token.kind}:${token.value}`,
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
