// Markdown —— 中性的 markdown 渲染（react-markdown + gfm），不依赖任何 chat 框架。
//
// 为什么自己写这一层：Astryx 自带的 Markdown 绑在它的设计系统上，而 shadcn 面是全裸 Tailwind、
// 不该为一个 markdown 去引聊天框架。这里只做"文本 → HTML"这一件事，两个表面共用。
//
// 组件归属（2026-12-02 按官方范例核对过，见 docs/… 与 review 记录）：
//   · 代码块 = `@diy-agent/ui-shadcn` 的 CodeBlock 组件族 + `useHighlightedCode`（shiki）
//     —— 与 shadcn 官方 AI 范例 examples/base/code-block-markdown.tsx 同一套结构
//     （CodeBlock > Header(Title + Actions(CopyButton)) > Content > Line）；
//   · 行内 code / 标题 / 列表 / 表格 / 引用 = react-markdown 的 components 映射（官方 Markdown
//     组件把这一层交给 Streamdown 的默认样式，我们没有 Streamdown，映射是这一步的等价物）。

import * as React from 'react';
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';

import { normalizeFences } from '@diy-agent/agent-ui';
import { normalizeUrls } from '../normalizeUrls';
import { remarkCitations } from '../markdown/citationRefs';
import { getFenceRenderer, type FenceAction } from '../extensions/fences';
import { CiteChip, refTargetOf } from './CiteChip';
import { MentionChip, TaskMentionChip } from './TaskMentionChip';
import {
    CodeBlock,
    CodeBlockActions,
    CodeBlockContent,
    CodeBlockCopyButton,
    CodeBlockHeader,
    CodeBlockLine,
    CodeBlockTitle,
    MediaZoom,
    useHighlightedCode,
} from '@diy-agent/ui-shadcn';
import { RequirementRefChip } from './RequirementRefChip';

/**
 * 「这段 code 处在 <pre> 里」= 块级代码块。
 *
 * 为什么不能用 className 判：react-markdown 从 v9 起去掉了 `code` 的 `inline` 参数，而 className 只带
 * `language-xxx`、**没写语言的围栏就是空串** —— 于是「行内 code」和「无语言代码块」长得一模一样。
 * 早先按 `language === undefined` 判行内，代价是无语言围栏整块被当行内渲染：换行被 CSS 折叠、
 * 字体不等宽，看起来就是「一段不换行的普通文字」（2026-12-02 用户报的原话）。
 *
 * 官方范例（shadcn 文档站的 components/markdown.tsx）用的是 Streamdown 给的 `data-block` 属性 ——
 * 同样是「库告诉我们这是块级」，而不是猜。react-markdown 没给这个属性，所以由 <pre> 声明（见下方的 pre）。
 */
const InBlockCode = React.createContext(false);

/** 从 `language-ts` 这类 className 里取语言名（官方范例同款一行正则）；取不到 = 空串（不猜） */
function languageOf(className: string | undefined): string {
    return /language-(\S+)/.exec(className ?? '')?.[1] ?? '';
}

/** 块级代码块：结构与 shadcn 官方 AI 范例 examples/base/code-block-markdown.tsx 一致 */
function MarkdownCodeBlock({ code, language }: { code: string; language: string }) {
    // 高亮也是官方的 useHighlightedCode：shiki 按需加载语言、逐行出 token；
    // 语言还没到 / 没写语言时它直接按行返回纯文本，不会白屏、也不会瞎猜配色。
    const lines = useHighlightedCode(code, language);

    return (
        <CodeBlock size="sm" className="my-2">
            <CodeBlockHeader>
                <CodeBlockTitle className="font-mono lowercase">{language || 'text'}</CodeBlockTitle>
                <CodeBlockActions>
                    <CodeBlockCopyButton value={code} />
                </CodeBlockActions>
            </CodeBlockHeader>
            <CodeBlockContent>
                {lines.map((line, index) => (
                    <CodeBlockLine key={index}>{line}</CodeBlockLine>
                ))}
            </CodeBlockContent>
        </CodeBlock>
    );
}

/** 代码节点：行内 code / 块级围栏（按 InBlockCode 上下文分），hook 在本组件顶层调用 */
function MarkdownCode({
    className,
    children,
    onFenceAction,
}: {
    className?: string | undefined;
    children?: React.ReactNode;
    onFenceAction?: ((action: FenceAction) => void) | undefined;
}): React.ReactNode {
    const inBlock = React.useContext(InBlockCode);
    if (!inBlock) {
        // 官方行内 code 是 `rounded-sm bg-muted px-1 py-0.5 font-mono`；
        // 字号按 docs/standards/design.md §2 用 text-xs（官方那个 text-[0.9em] 是任意值）。
        return <code className="rounded-sm bg-muted px-1 py-0.5 font-mono text-xs">{children}</code>;
    }
    const language = languageOf(className);
    const code = String(children ?? '').replace(/\n$/, '');
    // 注册表驱动的围栏渲染：语言 → renderer（A2UI / Mermaid 等由组合根注册），
    // 没注册的语言走默认代码块。渲染器解析失败时把 fallback 原样画回来。
    const renderer = getFenceRenderer(language);
    if (renderer !== undefined) {
        return (
            <>
                {renderer({
                    code,
                    language,
                    fallback: <MarkdownCodeBlock code={code} language={language} />,
                    ...(onFenceAction === undefined ? {} : { onAction: onFenceAction }),
                })}
            </>
        );
    }
    // 块级：没写语言也要当代码块画（不写语言 ≠ 行内）
    return <MarkdownCodeBlock code={code} language={language} />;
}

export const Markdown = React.memo(function Markdown({
    text,
    onLinkClick,
    onFenceAction,
}: {
    text: string;
    /** 点击链接时额外处理（桌面端开真正的浏览器窗口）；返回 false = 已拦下默认跳转 */
    onLinkClick?: (href: string, event: React.MouseEvent<HTMLAnchorElement>) => false | void;
    /** 围栏渲染器里的 UI 操作（A2UI 按钮等）→ 交给宿主；没有就丢弃 */
    onFenceAction?: (action: FenceAction) => void;
}) {
    // 渲染前先把「裹起来的地址」规范化：GFM 只认裸 URL，裹了 `**` / 反引号 / 中文括号就点不开
    // （2026-11-30 实测 about:blank#blocked）。提示词那边也在治（`OUTPUT_CONVENTIONS`），
    // 这一层是「就算模型违反也不让用户踩坑」的底线。
    // 先修围栏粘连（模型少换行把 ```lang 粘在正文末尾），再规范化行内地址 ——
    // 顺序不能反：normalizeUrls 靠围栏状态跳过代码，围墙没修好会把图内文字当正文改
    const safe = normalizeUrls(normalizeFences(text));
    return (
        <div className="text-sm leading-relaxed break-words">
            <ReactMarkdown
                remarkPlugins={[remarkGfm, remarkCitations]}
                // react-markdown 默认会把**不认识的协议**抹成空串（`requirement:xxx` → ''），
                // 那样 chip 就永远拿不到 id。只给自定义 scheme 放行，其余照旧走默认变换（防 XSS）。
                // 2026-12-10：`task:` / `gh:` / `path:` 是引用记号的 scheme（见 markdown/citationRefs.ts）。
                urlTransform={(url) =>
                    url.startsWith('requirement:') ||
                    url.startsWith('goal:') ||
                    url.startsWith('batch:') ||
                    url.startsWith('task:') ||
                    url.startsWith('mention:') ||
                    url.startsWith('gh:') ||
                    url.startsWith('path:')
                        ? url
                        : defaultUrlTransform(url)
                }
                components={{
                    p: ({ children }) => <p className="my-1.5">{children}</p>,
                    // 字号只用 docs/standards/design.md §2 的刻度（不写 text-[17px] 这类任意值）：级差靠字重与间距拉。
                    h1: ({ children }) => <h1 className="mt-3 mb-1.5 text-base font-semibold">{children}</h1>,
                    h2: ({ children }) => <h2 className="mt-3 mb-1.5 text-sm font-semibold">{children}</h2>,
                    h3: ({ children }) => <h3 className="mt-2 mb-1 text-sm font-medium">{children}</h3>,
                    ul: ({ children }) => <ul className="my-1.5 list-disc pl-5">{children}</ul>,
                    ol: ({ children }) => <ol className="my-1.5 list-decimal pl-5">{children}</ol>,
                    li: ({ children }) => <li className="my-0.5">{children}</li>,
                    a: ({ children, href }) => {
                        // `[标题](requirement:ID)` —— 需求引用：渲染成 chip（悬停看状态/验收，点开跳过去）。
                        // 仍然是**标准链接语法**，只是 scheme 自定义（见 components/RequirementRefChip.tsx 头注）。
                        if (href !== undefined && href.startsWith('requirement:')) {
                            return <RequirementRefChip requirementId={href.slice('requirement:'.length)} label={children} />;
                        }
                        // 提及记号：新 `[显示](mention:<type>:<id>)`（u41）或旧 `@1`（remarkCitations
                        // 拆成 `mention:1`，2026-12-20 u34）
                        if (href !== undefined && href.startsWith('mention:')) {
                            const rest = href.slice('mention:'.length);
                            const legacy = /^(\d+)$/.exec(rest);
                            if (legacy !== null) return <TaskMentionChip number={Number(legacy[1])} label={children} />;
                            const sep = rest.indexOf(':');
                            if (sep > 0) {
                                const kind = rest.slice(0, sep);
                                if (kind === 'task' || kind === 'project') {
                                    const raw = rest.slice(sep + 1);
                                    let id = raw;
                                    try {
                                        id = decodeURIComponent(raw);
                                    } catch {
                                        /* 坏的编码：按原文当 id。 */
                                    }
                                    return <MentionChip kind={kind} id={id} label={children} />;
                                }
                            }
                        }
                        // `#23` / `PR #787` / `docs/x.md` —— 引用记号（remarkCitations 拆出来的）
                        const target = refTargetOf(href);
                        if (target !== undefined) {
                            return <CiteChip target={target} label={children} />;
                        }
                        // 颜色用语义变量（docs/standards/design.md §1），不写 sky-400 这类固定值。
                        return (
                            <a
                                href={href}
                                target="_blank"
                                rel="noreferrer"
                                className="text-primary underline underline-offset-2"
                                onClick={
                                    onLinkClick === undefined
                                        ? undefined
                                        : (event) => {
                                              onLinkClick(href ?? '', event);
                                          }
                                }
                            >
                                {children}
                            </a>
                        );
                    },
                    // 抽成组件再调 useContext：在渲染回调里直接调 hook 会被 React Compiler 判成嵌套函数调 hook。
                    code: ({ className, children }) => (
                        <MarkdownCode className={className} onFenceAction={onFenceAction}>
                            {children}
                        </MarkdownCode>
                    ),
                    // 这里刻意**不产生 DOM**：块级代码的容器由 CodeBlock 组件画。
                    // 它的唯一职责是把「我在块级」传下去（见文件头的 InBlockCode）。
                    pre: ({ children }) => <InBlockCode.Provider value>{children}</InBlockCode.Provider>,
                    blockquote: ({ children }) => (
                        <blockquote className="my-1.5 border-l-2 border-border pl-3 text-muted-foreground">
                            {children}
                        </blockquote>
                    ),
                    table: ({ children }) => (
                        <div className="my-2 overflow-x-auto">
                            <table className="w-full border-collapse text-xs">{children}</table>
                        </div>
                    ),
                    th: ({ children }) => (
                        <th className="border border-border bg-muted/50 px-2 py-1 text-left font-semibold">
                            {children}
                        </th>
                    ),
                    td: ({ children }) => <td className="border border-border px-2 py-1">{children}</td>,
                    hr: () => <hr className="my-3 border-border" />,
                    // 宿主刻意不引 Tailwind preflight，img 没有缺省约束 —— 一张大图会直接把气泡撑开
                    img: ({ src, alt, title }) => {
                        if (src === undefined) return null;
                        return (
                            <MediaZoom
                                title={title ?? alt ?? '图片'}
                                content={
                                    <img
                                        src={src}
                                        alt={alt ?? ''}
                                        className="rounded-md object-contain"
                                        draggable={false}
                                    />
                                }
                            >
                                <img
                                    src={src}
                                    alt={alt ?? ''}
                                    title={title}
                                    className="my-1.5 max-w-full rounded-md border border-border"
                                />
                            </MediaZoom>
                        );
                    },
                }}
            >
                {safe}
            </ReactMarkdown>
        </div>
    );
});
